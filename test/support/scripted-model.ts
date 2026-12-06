import { OpenCode } from '@opencode/sdk'
import { Plugin } from '@opencode/plugin'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type ScriptedModelDef = {
  id: string
  name?: string
  image?: boolean
}

export type ScriptedHttpRequest = {
  kind: 'primary' | 'compaction' | 'title' | 'generate'
  sessionID: string
  agent: string
  model: { providerID: string; id: string; variant?: string }
  url: string
  method: string
  body: unknown
  request: Request
}

export type ScriptedToolCall = {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export type ScriptedHarnessOptions = {
  providerID?: string
  models: ScriptedModelDef[]
  plugins?: Plugin.Plugin[]
  onPrimary: (req: ScriptedHttpRequest) => Response | Promise<Response>
  onAuxiliary?: (req: ScriptedHttpRequest) => Response | Promise<Response>
  config?: Record<string, unknown>
}

export function sseResponse(chunks: unknown[], status = 200) {
  const payload = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(payload, { status, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

export function textResponse(text: string, finishReason = 'stop') {
  return sseResponse([
    { id: 'chatcmpl-scripted', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { id: 'chatcmpl-scripted', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ])
}

export function toolCallResponse(calls: ScriptedToolCall[]) {
  return sseResponse([
    {
      id: 'chatcmpl-scripted',
      object: 'chat.completion.chunk',
      choices: [{
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: calls.map((call, index) => ({
            index,
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
          })),
        },
        finish_reason: null,
      }],
    },
    { id: 'chatcmpl-scripted', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } },
  ])
}

export function httpErrorResponse(status: number, message: string, type = 'server_error') {
  return new Response(JSON.stringify({ error: { message, type } }), { status, headers: { 'content-type': 'application/json' } })
}

export function contentPolicyErrorResponse(code = 'sensitive_words_detected', message = 'Blocked by content filter') {
  return new Response(JSON.stringify({ error: { code, message, type: 'server_error' } }), { status: 500, headers: { 'content-type': 'application/json' } })
}

export function contentFilterStreamResponse(partial = '') {
  const chunks: unknown[] = []
  if (partial) chunks.push({ id: 'chatcmpl-scripted', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: partial }, finish_reason: null }] })
  chunks.push({ id: 'chatcmpl-scripted', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })
  return sseResponse(chunks)
}

export function abortableStreamResponse(signal: AbortSignal, options: { partial?: string; onStarted?: () => void } = {}) {
  const encoder = new TextEncoder()
  const first = `data: ${JSON.stringify({ id: 'chatcmpl-scripted', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: options.partial ?? 'Working...' }, finish_reason: null }] })}\n\n`
  let cleanup = () => {}
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(first))
      options.onStarted?.()
      const abort = () => {
        try { controller.error(new DOMException('The operation was aborted', 'AbortError')) } catch {}
      }
      if (signal.aborted) { abort(); return }
      signal.addEventListener('abort', abort, { once: true })
      cleanup = () => signal.removeEventListener('abort', abort)
    },
    cancel() { cleanup() },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

async function readBody(request: Request) {
  const raw = await request.clone().text()
  if (!raw) return undefined
  try { return JSON.parse(raw) } catch { return raw }
}

export async function createScriptedHarness(options: ScriptedHarnessOptions) {
  const providerID = options.providerID ?? 'scripted'
  const root = await mkdtemp(join(tmpdir(), 'relay-scripted-'))
  const workspaceDir = join(root, 'workspace')
  const configDir = join(root, 'config')
  await mkdir(workspaceDir, { recursive: true })
  await mkdir(configDir, { recursive: true })

  const requests: ScriptedHttpRequest[] = []
  const unexpectedRequests: string[] = []
  const unexpectedFetches: string[] = []

  const scriptedPlugin = Plugin.define({
    id: 'relay-scripted-model',
    async setup(ctx) {
      const providerTransform = await ctx.provider.transform(editor => {
        editor.update(providerID, provider => {
          provider.name = 'Scripted Test Provider'
          provider.package = '@opencode/ai/providers/openai-compatible'
          provider.activation = 'enabled'
          provider.settings = { baseURL: 'http://127.0.0.1:1/v1' }
        })
        for (const model of options.models) {
          editor.models.update(providerID, model.id, entry => {
            entry.name = model.name ?? model.id
            entry.status = 'active'
            entry.capabilities.tools = true
            entry.capabilities.input = model.image ? ['text', 'image'] : ['text']
            entry.capabilities.output = ['text']
            entry.limit = { context: 128000, output: 8192 }
          })
        }
      })

      const httpHook = await ctx.session.hook('http.request', async event => {
        const entry: ScriptedHttpRequest = {
          kind: event.kind,
          sessionID: event.sessionID,
          agent: event.agent,
          model: { providerID: event.model.providerID, id: event.model.id, ...(event.model.variant ? { variant: event.model.variant } : {}) },
          url: event.request.url,
          method: event.request.method,
          body: await readBody(event.request),
          request: event.request,
        }
        requests.push(entry)
        if (event.kind !== 'primary') {
          event.response = options.onAuxiliary ? await options.onAuxiliary(entry) : textResponse(`Scripted ${event.kind}`)
          return
        }
        try {
          event.response = await options.onPrimary(entry)
        } catch (failure) {
          unexpectedRequests.push(`${entry.kind}:${entry.model.providerID}/${entry.model.id}:${failure instanceof Error ? failure.message : String(failure)}`)
          throw failure
        }
      })

      return async () => {
        await httpHook.dispose()
        await providerTransform.dispose()
      }
    },
  })

  const failClosedFetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    unexpectedFetches.push(url)
    throw new Error(`Blocked unexpected outbound HTTP fetch in scripted test: ${url}`)
  }) as typeof globalThis.fetch

  const defaultModel = options.models[0]?.id ? `${providerID}/${options.models[0].id}` : undefined
  const configContent = JSON.stringify({
    ...(defaultModel ? { model: defaultModel } : {}),
    plugins: ['-opencode.provider.*'],
    ...(options.config ?? {}),
  })

  let closed = false
  let opencode: OpenCode.Interface | undefined
  try {
    opencode = await OpenCode.create({
      database: { path: ':memory:' },
      models: { fetch: false, snapshot: false },
      config: { directory: configDir, project: false, claude: false, content: configContent },
      instructions: { claude: false },
      fs: { filewatcher: false, fff: false },
      fetch: failClosedFetch,
      plugins: [scriptedPlugin, ...(options.plugins ?? [])],
    })
  } catch (failure) {
    await rm(root, { recursive: true, force: true })
    throw failure
  }

  async function close() {
    if (closed) return
    closed = true
    try { await opencode?.close() } finally { await rm(root, { recursive: true, force: true }) }
  }

  return { opencode, workspaceDir, configDir, providerID, requests, unexpectedRequests, unexpectedFetches, close }
}
