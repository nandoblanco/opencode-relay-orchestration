import type { Plugin } from '@opencode/plugin'
import type { ModelRef } from './config.ts'

export function sameModel(a: ModelRef | undefined, b: ModelRef | undefined) {
  return !!a && !!b && a.providerID === b.providerID && a.id === b.id && a.variant === b.variant
}
export function isInterruption(failure: unknown) {
  return failure instanceof Error && /abort|interrupt|cancel/i.test(`${failure.name} ${failure.message}`)
}
export function modelLabel(model: ModelRef | undefined) {
  return model ? `${model.providerID}/${model.id}${model.variant ? ` (${model.variant})` : ''}` : 'unavailable model'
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
export function createFallback(ctx: Plugin.Context) {
  const sessions = new Map<string, { model: ModelRef; fallback?: ModelRef; parentID?: string; used: boolean }>()
  return {
    track(sessionID: string, model: ModelRef, fallback?: ModelRef, parentID?: string) { sessions.set(sessionID, { model, fallback, parentID, used: false }) },
    model(sessionID: string) { return sessions.get(sessionID)?.model },
    forget(sessionID: string) { sessions.delete(sessionID) },
    async recover(sessionID: string, failed: unknown = false, validate?: (model: ModelRef) => Promise<boolean>) {
      if (isInterruption(failed)) return false
      const entry = sessions.get(sessionID)
      if (!entry || entry.used) return false
      const outcome = (await ctx.session.get({ sessionID })).outcome
      if (outcome === 'interrupted' || (!failed && outcome !== 'failed')) return false
      entry.used = true
      const model = entry.parentID ? await recoveryModel(ctx, entry.parentID, entry.model, entry.fallback) : entry.fallback
      if (!model || sameModel(model, entry.model)) return false
      if (validate && !await validate(model)) return false
      if (sessions.get(sessionID) !== entry) return false
      await ctx.session.switchModel({ sessionID, model })
      if (sessions.get(sessionID) !== entry) return false
      entry.model = model
      return true
    },
  }
}
