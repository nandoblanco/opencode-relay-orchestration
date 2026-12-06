import type { Plugin } from '@opencode/plugin'
import type { ModelRef } from './config.ts'

const debug = false
export const CONTENT_POLICY_ERROR_TYPE = 'provider.content-filter'
const PERMISSION_DENIAL_TAGS = new Set(['Permission.DeclinedError', 'Permission.BlockedError', 'Permission.CorrectedError'])

export type FailureKind = 'policy' | 'permission' | 'interrupted' | 'transient' | 'none'

function unwrapError(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
}
function normalizeVariant(variant?: string) {
  return variant && variant !== 'default' ? variant : undefined
}
export function sameModel(a: ModelRef | undefined, b: ModelRef | undefined) {
  return !!a && !!b && a.providerID === b.providerID && a.id === b.id && normalizeVariant(a.variant) === normalizeVariant(b.variant)
}
export function isContentPolicy(failure: unknown): boolean {
  const obj = unwrapError(failure)
  if (!obj) return false
  if (obj.type === CONTENT_POLICY_ERROR_TYPE) return true
  return obj.error !== undefined && obj.error !== failure && isContentPolicy(obj.error)
}
export function isPermissionDenial(failure: unknown): boolean {
  const obj = unwrapError(failure)
  if (!obj) return false
  if (typeof obj._tag === 'string' && PERMISSION_DENIAL_TAGS.has(obj._tag)) return true
  if (obj.type === 'permission.rejected') return true
  return obj.error !== undefined && obj.error !== failure && isPermissionDenial(obj.error)
}
export function isInterruption(failure: unknown): boolean {
  if (failure instanceof Error && /abort|interrupt|cancel/i.test(`${failure.name} ${failure.message}`)) return true
  const obj = unwrapError(failure)
  if (!obj) return false
  if (obj.type === 'aborted' || obj._tag === 'QuestionTool.CancelledError') return true
  return obj.error !== undefined && obj.error !== failure && isInterruption(obj.error)
}
export function modelLabel(model: ModelRef | undefined) {
  return model ? `${model.providerID}/${model.id}${model.variant ? ` (${model.variant})` : ''}` : 'unavailable model'
}
export function modelPolicyNotice(role: string, from: ModelRef | undefined) {
  return {
    description: `Relay ${role} stopped on content policy`,
    text: [
      `Relay ${role} stopped because ${modelLabel(from)} refused the request on content-policy grounds. No automatic model replacement or continuation will be attempted.`,
      role === 'planner' ? 'The draft, existing tasks, checks, and user decisions are preserved.' : role === 'explorer' ? 'The Relay draft is preserved. No incomplete explorer result was recorded.' : 'Existing work, completed tasks, verification evidence, and approval gates are preserved.',
      'Saved role settings are unchanged.',
      'Review and rephrase the request before resuming. Do not route the unchanged refused request to another model or retry automatically.',
    ].join('\n'),
  }
}
export function modelRecoveryNotice(role: string, from: ModelRef | undefined, to?: ModelRef) {
  const action = role === 'planner' ? '/relay --session-model' : role === 'explorer' ? 'retry relay_explore' : '/relay-resume'
  return {
    description: `Relay ${role} model ${to ? 'switched' : 'stopped'}`,
    text: [
      to ? `Relay ${role} switched from ${modelLabel(from)} to ${modelLabel(to)}. Continuing in the existing session; no restart of completed work.` : `Relay ${role} stopped on ${modelLabel(from)}. No further automatic model replacement will be attempted.`,
      role === 'planner' ? 'The draft, existing tasks, checks, and user decisions are preserved.' : role === 'explorer' ? 'The Relay draft is preserved. No incomplete explorer result was recorded.' : 'Existing work, completed tasks, verification evidence, and approval gates are preserved.',
      'Saved role settings are unchanged.',
      to ? 'Notify the user concisely about this model switch. No action is required; do not restart or resume Relay yourself.' : `Notify the user that execution stopped. Select a working chat model, then ${action}. Wait for the user; do not retry or resume automatically.`,
    ].join('\n'),
  }
}
export async function recoveryModel(ctx: Plugin.Context, sessionID: string, failed: ModelRef | undefined, starting?: ModelRef) {
  const selected = (await ctx.session.get({ sessionID })).model
  if (selected && !sameModel(selected, failed)) return selected
  if (starting && !sameModel(starting, failed)) return starting
}
async function latestTurnError(ctx: Plugin.Context, sessionID: string): Promise<unknown> {
  if (typeof ctx.session?.context !== 'function') return undefined
  let messages
  try { messages = await ctx.session.context({ sessionID }) }
  catch { return undefined }
  if (!Array.isArray(messages) || !messages.length) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { type?: string; error?: unknown; content?: Array<{ type?: string; state?: { status?: string; error?: unknown } }> }
    if (message.type === 'user' || message.type === 'synthetic') break
    if (message.type === 'idle') {
      if (message.error !== undefined) return message.error
      continue
    }
    if (message.type === 'assistant') {
      if (message.error !== undefined) return message.error
      const toolErr = Array.isArray(message.content)
        ? message.content.findLast(part => part.type === 'tool' && part.state?.status === 'error' && part.state.error !== undefined)?.state?.error
        : undefined
      if (toolErr !== undefined && (isContentPolicy(toolErr) || isPermissionDenial(toolErr) || isInterruption(toolErr))) return toolErr
    }
  }
  return undefined
}
function directKind(failure: unknown): Exclude<FailureKind, 'transient' | 'none'> | undefined {
  if (isContentPolicy(failure)) return 'policy'
  if (isPermissionDenial(failure)) return 'permission'
  if (isInterruption(failure)) return 'interrupted'
  return undefined
}
export function createFallback(ctx: Plugin.Context) {
  const sessions = new Map<string, { model: ModelRef; fallback?: ModelRef; parentID?: string; used: boolean; lastError?: unknown }>()
  async function classifyFailure(sessionID: string, failed: unknown = false): Promise<FailureKind> {
    const direct = directKind(failed)
    if (direct) {
      if (debug) console.log('Relay fallback direct classification:', sessionID, direct)
      return direct
    }
    const recorded = directKind(sessions.get(sessionID)?.lastError)
    if (recorded) {
      if (debug) console.log('Relay fallback recorded classification:', sessionID, recorded)
      return recorded
    }
    const outcome = (await ctx.session.get({ sessionID })).outcome
    const turnError = await latestTurnError(ctx, sessionID)
    const contextKind = directKind(turnError)
    if (contextKind) {
      if (debug) console.log('Relay fallback context classification:', sessionID, contextKind)
      return contextKind
    }
    if (outcome === 'interrupted') return 'interrupted'
    if (failed || outcome === 'failed') return 'transient'
    return 'none'
  }
  return {
    track(sessionID: string, model: ModelRef, fallback?: ModelRef, parentID?: string) { sessions.set(sessionID, { model, fallback, parentID, used: false }) },
    recordError(sessionID: string, error: unknown) { const entry = sessions.get(sessionID); if (entry) entry.lastError = error },
    clearError(sessionID: string) { const entry = sessions.get(sessionID); if (entry) delete entry.lastError },
    classifyFailure,
    model(sessionID: string) { return sessions.get(sessionID)?.model },
    forget(sessionID: string) { sessions.delete(sessionID) },
    async recover(sessionID: string, failed: unknown = false, validate?: (model: ModelRef) => Promise<boolean>) {
      if (directKind(failed)) return false
      const entry = sessions.get(sessionID)
      if (!entry || entry.used) return false
      if (directKind(entry.lastError)) return false
      const outcome = (await ctx.session.get({ sessionID })).outcome
      if (outcome === 'interrupted' || (!failed && outcome !== 'failed')) return false
      const turnError = await latestTurnError(ctx, sessionID)
      if (directKind(turnError)) return false
      entry.used = true
      const model = entry.parentID ? await recoveryModel(ctx, entry.parentID, entry.model, entry.fallback) : entry.fallback
      if (!model || sameModel(model, entry.model)) return false
      if (validate && !await validate(model)) return false
      if (sessions.get(sessionID) !== entry) return false
      await ctx.session.switchModel({ sessionID, model })
      if (sessions.get(sessionID) !== entry) return false
      entry.model = model
      delete entry.lastError
      return true
    },
  }
}
