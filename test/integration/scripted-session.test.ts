import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Plugin } from '@opencode/plugin'
import relayPlugin, { setup as setupRelay } from '../../src/server.ts'
import { RelayRpc, type RelayApi } from '../../src/rpc.ts'
import {
  abortableStreamResponse,
  contentFilterStreamResponse,
  contentPolicyErrorResponse,
  createScriptedHarness,
  httpErrorResponse,
  textResponse,
  toolCallResponse,
} from '../support/scripted-model.ts'

const PROVIDER = 'scripted'
const MODELS = [
  { id: 'session-recovery', name: 'Session Recovery Model' },
  { id: 'planner-primary', name: 'Planner Primary Model' },
  { id: 'builder-worker', name: 'Builder Model' },
  { id: 'reviewer-worker', name: 'Reviewer Model', image: true },
  { id: 'explorer-worker', name: 'Explorer Model' },
]

function configuredRelay(options: Record<string, unknown>) {
  return Plugin.define({
    id: 'opencode-relay-orchestration',
    setup: ctx => setupRelay({ ...ctx, options }),
  })
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 10000, stepMs = 40): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value !== undefined) return value
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`)
}

function assistantText(messages: readonly { type: string; content?: readonly { type: string; text?: string }[] }[]) {
  return messages
    .filter(message => message.type === 'assistant')
    .flatMap(message => message.content ?? [])
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
}

describe('Relay scripted OpenCode SDK sessions', () => {
  it('completes a minimal text response with zero outbound network calls', async () => {
    let calls = 0
    const harness = await createScriptedHarness({
      providerID: PROVIDER,
      models: MODELS,
      plugins: [relayPlugin],
      onPrimary(req) {
        calls++
        assert.equal(req.model.providerID, PROVIDER)
        assert.equal(req.model.id, 'session-recovery')
        return textResponse('Scripted hello from OpenCode 2.4.5')
      },
    })
    try {
      const session = await harness.opencode.sessions.create({
        location: { directory: harness.workspaceDir },
        model: { providerID: PROVIDER, id: 'session-recovery' },
      })
      await harness.opencode.sessions.prompt({ sessionID: session.id, text: 'Say hello' })
      await harness.opencode.sessions.wait({ sessionID: session.id })
      const context = await harness.opencode.sessions.context({ sessionID: session.id })
      const info = await harness.opencode.sessions.get({ sessionID: session.id })
      const text = assistantText(context as never)
      assert.match(text, /Scripted hello from OpenCode 2\.4\.5/, JSON.stringify({ info, context, requests: harness.requests.map(r => ({ kind: r.kind, model: r.model })), unexpectedFetches: harness.unexpectedFetches }))
      const generated = await harness.opencode.sessions.generate({
        sessionID: session.id,
        prompt: 'Summarize in three words',
      })
      assert.match(generated.text, /Scripted generate/)
      await harness.opencode.sessions.compact({ sessionID: session.id })
      await harness.opencode.sessions.wait({ sessionID: session.id })
      const kinds = new Set(harness.requests.map(req => req.kind))
      assert.ok(kinds.has('primary'))
      assert.ok(kinds.has('generate'))
      assert.ok(kinds.has('compaction'))
      assert.equal(calls, 1)
      assert.deepEqual(harness.unexpectedFetches, [])
      assert.deepEqual(harness.unexpectedRequests, [])
    } finally {
      await harness.close()
    }
  })

  it('executes Relay draft tools and waits on human relay.approve permission', async () => {
    let step = 0
    const relay = configuredRelay({
      brainstormFirst: false,
      roles: {
        planner: { providerID: PROVIDER, id: 'planner-primary' },
        builder: { providerID: PROVIDER, id: 'builder-worker' },
        reviewer: { providerID: PROVIDER, id: 'reviewer-worker' },
        explorer: { providerID: PROVIDER, id: 'explorer-worker' },
      },
    })
    const harness = await createScriptedHarness({
      providerID: PROVIDER,
      models: MODELS,
      plugins: [relay],
      onPrimary(req) {
        step++
        assert.equal(req.model.id, step <= 2 ? 'planner-primary' : 'session-recovery')
        if (step === 1) {
          return toolCallResponse([{
            id: 'call_plan_add',
            name: 'relay_plan_add',
            arguments: {
              tasks: [{ title: 'Implement scripted check', allowedPaths: ['src/'] }],
              checks: [{ name: 'unit', command: 'npm test', adapter: 'command', policy: 'automated-required', scope: 'final' }],
            },
          }])
        }
        if (step === 2) {
          return toolCallResponse([{
            id: 'call_plan_submit',
            name: 'relay_plan_submit',
            arguments: {},
          }])
        }
        return textResponse('Plan submitted and waiting for human approval.')
      },
    })
    try {
      const session = await harness.opencode.sessions.create({
        location: { directory: harness.workspaceDir },
        model: { providerID: PROVIDER, id: 'session-recovery' },
      })
      await harness.opencode.sessions.prompt({ sessionID: session.id, text: '/relay Draft scripted verification plan' })
      await harness.opencode.sessions.wait({ sessionID: session.id })

      const permissions = await waitFor(async () => {
        const list = await harness.opencode.permission.list({ sessionID: session.id })
        const match = list.filter((item: { action: string; sessionID: string }) => item.action === 'relay.approve' && item.sessionID === session.id)
        return match.length ? match : undefined
      })
      assert.equal(permissions.length, 1)

      const rpc = harness.opencode.rpc(RelayRpc) as unknown as RelayApi
      const loc = { location: { directory: harness.workspaceDir } }
      const records = await rpc.listRecords({}, loc)
      assert.equal(records.length, 1)
      assert.equal(records[0].phase, 'draft')
      assert.equal(records[0].tasks.length, 1)
      assert.equal(records[0].tasks[0].title, 'Implement scripted check')
      assert.equal(records[0].checks.length, 1)
      assert.ok(records[0].pendingApproval)

      await harness.opencode.permission.reply({ sessionID: session.id, requestID: permissions[0].id, decision: 'reject' })
      const afterReject = await waitFor(async () => {
        const list = await rpc.listRecords({}, loc)
        return list[0]?.pendingApproval ? undefined : list[0]
      })
      assert.equal(afterReject.phase, 'draft')
      assert.equal(afterReject.approvalResult?.outcome, 'rejected')
      const exported = await rpc.exportReport({ recordID: afterReject.id }, loc)
      assert.ok(exported.markdown.includes(`\`${session.id}\` (<opencode://session/${session.id}>)`))
      await harness.opencode.sessions.update({ sessionID: session.id, archived: true })
      const archivedBefore = await harness.opencode.sessions.get({ sessionID: session.id })
      assert.ok(archivedBefore.time.archived)
      const exportedArchived = await rpc.exportReport({ recordID: afterReject.id }, loc)
      assert.ok(exportedArchived.markdown.includes(`opencode://session/${session.id}`))
      const archivedAfter = await harness.opencode.sessions.get({ sessionID: session.id })
      assert.equal(archivedAfter.time.archived, archivedBefore.time.archived)
      assert.deepEqual(harness.unexpectedFetches, [])
      assert.deepEqual(harness.unexpectedRequests, [])
    } finally {
      await harness.close()
    }
  })

  it('recovers once to the explicit recovery model after a scripted HTTP 500 failure', async () => {
    const primaryModels: string[] = []
    const relay = configuredRelay({
      brainstormFirst: false,
      roles: {
        planner: { providerID: PROVIDER, id: 'planner-primary' },
        builder: { providerID: PROVIDER, id: 'builder-worker' },
        reviewer: { providerID: PROVIDER, id: 'reviewer-worker' },
      },
    })
    const harness = await createScriptedHarness({
      providerID: PROVIDER,
      models: MODELS,
      plugins: [relay],
      onPrimary(req) {
        primaryModels.push(req.model.id)
        if (req.model.id === 'planner-primary') {
          return httpErrorResponse(500, 'Synthetic upstream 500 failure')
        }
        assert.equal(req.model.id, 'session-recovery')
        return textResponse('Recovered on session-recovery model.')
      },
    })
    try {
      const session = await harness.opencode.sessions.create({
        location: { directory: harness.workspaceDir },
        model: { providerID: PROVIDER, id: 'session-recovery' },
      })
      await harness.opencode.sessions.prompt({ sessionID: session.id, text: '/relay Recover from 500' })
      const recovered = await waitFor(async () => {
        await harness.opencode.sessions.wait({ sessionID: session.id })
        const context = await harness.opencode.sessions.context({ sessionID: session.id })
        const text = assistantText(context as never)
        return text.includes('Recovered on session-recovery model.') ? text : undefined
      })
      assert.match(recovered, /Recovered on session-recovery model\./)
      assert.deepEqual(primaryModels, ['planner-primary', 'session-recovery'])

      const info = await harness.opencode.sessions.get({ sessionID: session.id })
      assert.equal(info.model?.id, 'session-recovery')
      assert.deepEqual(harness.unexpectedFetches, [])
      assert.deepEqual(harness.unexpectedRequests, [])
    } finally {
      await harness.close()
    }
  })

  it('stops without switching models on scripted HTTP 500 content-policy refusal', async () => {
    const primaryModels: string[] = []
    const relay = configuredRelay({
      brainstormFirst: false,
      roles: {
        planner: { providerID: PROVIDER, id: 'planner-primary' },
        builder: { providerID: PROVIDER, id: 'builder-worker' },
        reviewer: { providerID: PROVIDER, id: 'reviewer-worker' },
      },
    })
    const harness = await createScriptedHarness({
      providerID: PROVIDER,
      models: MODELS,
      plugins: [relay],
      onPrimary(req) {
        primaryModels.push(req.model.id)
        return contentPolicyErrorResponse('sensitive_words_detected')
      },
    })
    try {
      const session = await harness.opencode.sessions.create({
        location: { directory: harness.workspaceDir },
        model: { providerID: PROVIDER, id: 'session-recovery' },
      })
      await harness.opencode.sessions.prompt({ sessionID: session.id, text: '/relay Policy refusal check' })
      await harness.opencode.sessions.wait({ sessionID: session.id })
      await new Promise(resolve => setTimeout(resolve, 150))

      assert.deepEqual(primaryModels, ['planner-primary'])
      const info = await harness.opencode.sessions.get({ sessionID: session.id })
      assert.equal(info.model?.id, 'planner-primary')
      assert.equal(info.outcome, 'failed')

      const context = await harness.opencode.sessions.context({ sessionID: session.id })
      const errors = (context as { error?: { type?: string } }[]).map(item => item.error?.type).filter(Boolean)
      assert.ok(errors.includes('provider.content-filter'), `expected provider.content-filter in ${JSON.stringify(errors)}`)
      const inbox = await harness.opencode.sessions.inbox.list({ sessionID: session.id })
      assert.ok(inbox.some((item: { type: string; payload?: { text?: string } }) => item.type === 'synthetic' && typeof item.payload?.text === 'string' && /content-policy grounds/i.test(item.payload.text)))
      assert.deepEqual(harness.unexpectedFetches, [])
      assert.deepEqual(harness.unexpectedRequests, [])
    } finally {
      await harness.close()
    }
  })

  it('stops without switching models on scripted stream content_filter finish', async () => {
    const primaryModels: string[] = []
    const relay = configuredRelay({
      brainstormFirst: false,
      roles: {
        planner: { providerID: PROVIDER, id: 'planner-primary' },
        builder: { providerID: PROVIDER, id: 'builder-worker' },
        reviewer: { providerID: PROVIDER, id: 'reviewer-worker' },
      },
    })
    const harness = await createScriptedHarness({
      providerID: PROVIDER,
      models: MODELS,
      plugins: [relay],
      onPrimary(req) {
        primaryModels.push(req.model.id)
        return contentFilterStreamResponse('Partial output before filter')
      },
    })
    try {
      const session = await harness.opencode.sessions.create({
        location: { directory: harness.workspaceDir },
        model: { providerID: PROVIDER, id: 'session-recovery' },
      })
      await harness.opencode.sessions.prompt({ sessionID: session.id, text: '/relay Stream content filter check' })
      await harness.opencode.sessions.wait({ sessionID: session.id })
      await new Promise(resolve => setTimeout(resolve, 150))

      assert.deepEqual(primaryModels, ['planner-primary'])
      const info = await harness.opencode.sessions.get({ sessionID: session.id })
      assert.equal(info.model?.id, 'planner-primary')
      assert.equal(info.outcome, 'failed')

      const context = await harness.opencode.sessions.context({ sessionID: session.id })
      const errors = (context as { error?: { type?: string } }[]).map(item => item.error?.type).filter(Boolean)
      assert.ok(errors.includes('provider.content-filter'), `expected provider.content-filter in ${JSON.stringify(errors)}`)
      const inbox = await harness.opencode.sessions.inbox.list({ sessionID: session.id })
      assert.ok(inbox.some((item: { type: string; payload?: { text?: string } }) => item.type === 'synthetic' && typeof item.payload?.text === 'string' && /content-policy grounds/i.test(item.payload.text)))
      assert.deepEqual(harness.unexpectedFetches, [])
      assert.deepEqual(harness.unexpectedRequests, [])
    } finally {
      await harness.close()
    }
  })

  it('settles an interrupted streaming step cleanly without triggering model fallback', async () => {
    const primaryModels: string[] = []
    let resolveStarted!: () => void
    const started = new Promise<void>(resolve => { resolveStarted = resolve })
    const relay = configuredRelay({
      brainstormFirst: false,
      roles: {
        planner: { providerID: PROVIDER, id: 'planner-primary' },
        builder: { providerID: PROVIDER, id: 'builder-worker' },
        reviewer: { providerID: PROVIDER, id: 'reviewer-worker' },
      },
    })
    const harness = await createScriptedHarness({
      providerID: PROVIDER,
      models: MODELS,
      plugins: [relay],
      onPrimary(req) {
        primaryModels.push(req.model.id)
        return abortableStreamResponse(req.request.signal, { partial: 'Streaming before interrupt', onStarted: resolveStarted })
      },
    })
    try {
      const session = await harness.opencode.sessions.create({
        location: { directory: harness.workspaceDir },
        model: { providerID: PROVIDER, id: 'session-recovery' },
      })
      const abortEvents = new AbortController()
      const firstToken = (async () => {
        for await (const event of harness.opencode.events.subscribe({ types: ['session.text.delta'], signal: abortEvents.signal })) {
          if (event.data.sessionID === session.id) return
        }
      })()
      await harness.opencode.sessions.prompt({ sessionID: session.id, text: '/relay Interrupt active stream' })
      try {
        await Promise.race([
          Promise.all([started, firstToken]),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for stream output')), 5000)),
        ])
      } finally {
        abortEvents.abort()
      }
      await harness.opencode.sessions.interrupt({ sessionID: session.id })
      await harness.opencode.sessions.wait({ sessionID: session.id })
      await new Promise(resolve => setTimeout(resolve, 150))

      assert.deepEqual(primaryModels, ['planner-primary'])
      const info = await harness.opencode.sessions.get({ sessionID: session.id })
      assert.equal(info.outcome, 'interrupted')
      assert.equal(info.model?.id, 'planner-primary')

      const history = await harness.opencode.message.list({ sessionID: session.id })
      const assistants = (history.data as { type: string; finish?: string; error?: { type?: string } }[]).filter(item => item.type === 'assistant')
      assert.equal(assistants.length, 1)
      assert.equal(assistants[0].error?.type, 'aborted')
      assert.deepEqual(harness.unexpectedFetches, [])
      assert.deepEqual(harness.unexpectedRequests, [])
    } finally {
      await harness.close()
    }
  })

  it('fails closed on unexpected scripted primary requests without outbound fetches', async () => {
    const harness = await createScriptedHarness({
      providerID: PROVIDER,
      models: MODELS,
      plugins: [relayPlugin],
      onPrimary(req) {
        throw new Error(`Unexpected primary request for ${req.model.providerID}/${req.model.id}`)
      },
    })
    try {
      const session = await harness.opencode.sessions.create({
        location: { directory: harness.workspaceDir },
        model: { providerID: PROVIDER, id: 'session-recovery' },
      })
      await harness.opencode.sessions.prompt({ sessionID: session.id, text: 'Trigger unexpected request' })
      await harness.opencode.sessions.wait({ sessionID: session.id })
      const info = await harness.opencode.sessions.get({ sessionID: session.id })
      assert.equal(info.outcome, 'failed')
      assert.equal(harness.unexpectedRequests.length, 1)
      assert.match(harness.unexpectedRequests[0], /Unexpected primary request for scripted\/session-recovery/)
      assert.deepEqual(harness.unexpectedFetches, [])
    } finally {
      await harness.close()
    }
  })
})
