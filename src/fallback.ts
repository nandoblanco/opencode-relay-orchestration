import type { Plugin } from '@opencode/plugin'
import type { ModelRef } from './config.ts'

export function createFallback(ctx: Plugin.Context) {
  const sessions = new Map<string, { model: ModelRef; fallback?: ModelRef; used: boolean }>()
  return {
    track(sessionID: string, model: ModelRef, fallback?: ModelRef) { sessions.set(sessionID, { model, fallback, used: false }) },
    forget(sessionID: string) { sessions.delete(sessionID) },
    async recover(sessionID: string, failed: unknown = false, validate?: (model: ModelRef) => Promise<boolean>) {
      if (failed instanceof Error && /abort|interrupt|cancel/i.test(`${failed.name} ${failed.message}`)) return false
      const entry = sessions.get(sessionID)
      if (!entry || entry.used || !/(?:^|[-_/])neon(?:$|[-_/])/i.test(entry.model.id) || !entry.fallback) return false
      const model = entry.fallback
      if (/(?:^|[-_/])neon(?:$|[-_/])/i.test(model.id)) return false
      if (model.providerID === entry.model.providerID && model.id === entry.model.id) return false
      const outcome = (await ctx.session.get({ sessionID })).outcome
      if (outcome === 'interrupted' || (!failed && outcome !== 'failed')) return false
      entry.used = true
      if (validate && !await validate(model)) return false
      if (sessions.get(sessionID) !== entry) return false
      await ctx.session.switchModel({ sessionID, model })
      if (sessions.get(sessionID) !== entry) return false
      entry.model = model
      return true
    },
  }
}
