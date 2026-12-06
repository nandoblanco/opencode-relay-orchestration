import { randomUUID } from 'node:crypto'
import { readLimits } from './config.ts'
import type { Plugin } from '@opencode/plugin'
type Context = Plugin.Context

import { statuses, transitions, isApproved, checkScope, type RecordInfo, type Op, type Phase, type PhaseAction, type RunInfo, type Check, type Evidence } from './model.ts'
import { validateAllowedPaths } from './scope.ts'
export { statuses, phases, transitions, phaseActions, isApproved, type RecordInfo, type Op, type Status, type Phase, type PhaseAction, type Owner } from './model.ts'
export class StoreError extends Error {
  code: 'stale_revision' | 'not_found' | 'approval_denied' | 'approval_withdrawn' | 'approval_required' | 'invalid_op' | 'approval_pending' | 'storage_inconsistent' | 'limit_exceeded' | 'verification_incomplete'
  currentRevision?: number
  constructor(code: StoreError['code'], currentRevision?: number, message?: string) {
    super(message ?? code); this.code = code; this.currentRevision = currentRevision
  }
}
export function migrate(value: unknown): RecordInfo {
  let record = structuredClone(value) as RecordInfo
  if ((record.schemaVersion as number) === 1) {
    const approved = isApproved(record, 'plan')
    const planRevision = approved ? record.approvals.at(-1)!.revision : record.revision
    record = { ...record, schemaVersion: 2 as 3, planRevision, phase: approved ? 'approved' : 'draft', tasks: record.tasks.map(task => ({ ...task, fixCycles: 0 })), approvals: record.approvals.map(approval => ({ ...approval, planRevision: approval.revision })) }
  }
  if ((record.schemaVersion as number) === 2) record = { ...record, schemaVersion: 3, checks: [] }
  return record
}
const CHECK_CONTROL = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u{e0000}-\u{e007f}]/u
const CHECK_KEYS = ['id', 'name', 'adapter', 'command', 'cwd', 'policy', 'scope', 'preflight', 'reason', 'screenshotDir', 'timeoutMs']
const CHECK_PATCH_KEYS = ['name', 'command', 'cwd', 'adapter', 'policy', 'scope', 'preflight', 'reason']
export function validateCheckCwd(cwd: unknown): string | undefined {
  if (cwd === undefined) return undefined
  if (typeof cwd !== 'string') throw new StoreError('invalid_op', undefined, 'Invalid check cwd: must be a repo-relative directory path.')
  const trimmed = cwd.trim()
  if (!trimmed || Array.from(trimmed).length > 200 || CHECK_CONTROL.test(trimmed)) throw new StoreError('invalid_op', undefined, 'Invalid check cwd: must be a non-empty repo-relative directory path (max 200 chars) without control characters.')
  if (/^(?:[a-z]:|[\\/])/i.test(trimmed)) throw new StoreError('invalid_op', undefined, `Invalid check cwd "${trimmed}": path must be repo-relative.`)
  if (trimmed.split(/[\\/]/).includes('..')) throw new StoreError('invalid_op', undefined, `Invalid check cwd "${trimmed}": path cannot traverse parent directories ("..").`)
  return trimmed
}
export function lintCheckCommand(command: string): string | undefined {
  for (const segment of command.split(/&&|\|\||;/)) {
    const tokens: string[] = []
    for (const match of segment.matchAll(/"([^"]+)"|'([^']+)'|(\S+)/g)) {
      const value = match[1] ?? match[2] ?? match[3]
      if (value) tokens.push(value)
    }
    if (!tokens.length) continue
    const bin = tokens[0].toLowerCase()
    if (bin !== 'npm' && bin !== 'npm.cmd') continue
    let prefixDir: string | undefined
    let subcommand: string | undefined
    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i]
      if (token === '--') break
      if (token === '--prefix') { prefixDir = tokens[i + 1] ?? ''; i++; continue }
      if (token.startsWith('--prefix=')) { prefixDir = token.slice('--prefix='.length); continue }
      if (token.startsWith('-')) continue
      if (!subcommand) subcommand = token
    }
    if (prefixDir !== undefined && subcommand === 'pack') {
      const dir = prefixDir.replace(/^[./\\]+/, '') || '<dir>'
      return `Check command uses "npm --prefix ... pack", which ignores --prefix and packs the wrong directory. Set check cwd to "${dir}" with "npm pack --dry-run", or use "npm pack --dry-run ./${dir}".`
    }
  }
  return undefined
}
export function validateCheck(check: Check) {
  if (!check || typeof check !== 'object' || Object.keys(check).some(key => !CHECK_KEYS.includes(key))) throw new StoreError('invalid_op')
  for (const [key, max] of [['id', 200], ['name', 120], ['command', 160]] as const) if (typeof check[key] !== 'string' || !check[key].trim() || Array.from(check[key]).length > max) throw new StoreError('invalid_op')
  for (const value of [check.name, check.command, check.cwd, check.reason, check.screenshotDir]) if (typeof value === 'string' && CHECK_CONTROL.test(value)) throw new StoreError('invalid_op')
  if (!['command', 'playwright'].includes(check.adapter) || !['automated-required', 'manual-allowed', 'not-applicable'].includes(check.policy)) throw new StoreError('invalid_op')
  if (check.scope !== undefined && !['task', 'final'].includes(check.scope)) throw new StoreError('invalid_op')
  if (check.preflight !== undefined && (typeof check.preflight !== 'boolean' || (check.preflight && checkScope(check) !== 'task'))) throw new StoreError('invalid_op')
  if (check.reason !== undefined && (typeof check.reason !== 'string' || Array.from(check.reason).length > 500) || check.policy === 'not-applicable' && !check.reason?.trim()) throw new StoreError('invalid_op')
  if (check.cwd !== undefined) validateCheckCwd(check.cwd)
  if (check.screenshotDir !== undefined && (check.adapter !== 'playwright' || typeof check.screenshotDir !== 'string' || !check.screenshotDir.trim() || /^(?:[a-z]:|[\\/])/i.test(check.screenshotDir) || check.screenshotDir.split(/[\\/]/).includes('..'))) throw new StoreError('invalid_op')
  if (check.timeoutMs !== undefined && (!Number.isSafeInteger(check.timeoutMs) || check.timeoutMs <= 0 || check.timeoutMs > 1800000)) throw new StoreError('invalid_op')
  const lint = lintCheckCommand(check.command)
  if (lint) throw new StoreError('invalid_op', undefined, lint)
}

// One writer for every store instance in this module, including different locations.
let queue: Promise<unknown> = Promise.resolve()
function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work)
  queue = next.catch(() => {})
  return next
}

export function createStore(storage: Context['storage'], location: RecordInfo['location'], limits: { maxRunningTasks?: unknown; maxFixCycles?: unknown } = {}) {
  let { maxRunningTasks, maxFixCycles } = readLimits(limits)
  const prefix = `relay/records/${encodeURIComponent(location.projectID)}/`
  const runPrefix = `relay/runs/${encodeURIComponent(location.projectID)}/`
  const evidencePrefix = `relay/evidence/${encodeURIComponent(location.projectID)}/`
  async function listEvidence(id: string): Promise<Evidence[]> {
    await get(id)
    const evidence: Evidence[] = []; let after: string | undefined
    do {
      const page = await storage.scan({ prefix: `${evidencePrefix}${id}/`, after, limit: 100 })
      evidence.push(...page.entries.map(entry => entry.value as Evidence)); after = page.next
    } while (after)
    const order = { unverified: 0, failed: 1, passed: 2, 'manually verified': 3 }
    return evidence.sort((a, b) => a.endedAt - b.endedAt || a.startedAt - b.startedAt || order[a.result] - order[b.result] || a.id.localeCompare(b.id))
  }
  async function saveEvidence(input: Omit<Evidence, 'id'>) {
    const evidence = { ...input, id: randomUUID() }
    await storage.set(`${evidencePrefix}${input.recordID}/${evidence.id}`, evidence)
    return evidence
  }
  async function verification(record: RecordInfo) {
    const checks = record.checks.filter(check => check.policy !== 'not-applicable')
    if (!checks.length) return
    const taskChecks = checks.filter(check => checkScope(check) === 'task')
    const finalChecks = checks.filter(check => checkScope(check) === 'final')
    const midFlightTaskChecks = taskChecks.filter(check => check.exemptReviewIDs?.length)
    const runs = await listRuns(record.id); const evidence = await listEvidence(record.id)
    const evidenceByID = new Map(evidence.map(item => [item.id, item]))
    const valid = (item: Evidence | undefined, check: Check) => Boolean(item && (item.result === 'passed' || item.result === 'manually verified' && check.policy === 'manual-allowed'))
    const entries = record.tasks.map(task => {
      const build = runs.findLast(run => run.taskID === task.id && run.stage === 'build' && run.status === 'reported')
      const review = runs.findLast(run => run.taskID === task.id && run.stage === 'review' && run.status === 'reported' && run.report && 'verdict' in run.report && run.report.verdict === 'approve')
      return { task, build, review }
    })
    let finalSatisfied = !finalChecks.length
    const midFlightSatisfied = new Set<string>()
    for (const { task, build, review } of entries) {
      if (!build || !review || review.startedAt < build.startedAt || !review.evidenceIDs) throw new StoreError('verification_incomplete')
      const requiredTaskChecks = taskChecks.filter(check => !check.exemptReviewIDs?.includes(review.id))
      const taskCurrent = requiredTaskChecks.map(check => evidence.findLast(item => item.taskID === task.id && item.checkID === check.id && item.buildRunID === build.id))
      if (taskCurrent.some((item, index) => !valid(item, requiredTaskChecks[index])) || taskCurrent.some(item => !review.evidenceIDs!.includes(item!.id))) throw new StoreError('verification_incomplete')
      const finalCurrent = finalChecks.map(check => evidence.findLast(item => item.taskID === task.id && item.checkID === check.id && item.buildRunID === build.id))
      const hasFinalEvidence = finalChecks.length > 0 && finalCurrent.every((item, index) => valid(item, finalChecks[index])) && finalCurrent.every(item => review.evidenceIDs!.includes(item!.id))
      const requiredCheckIDs = new Set([...requiredTaskChecks.map(check => check.id), ...(hasFinalEvidence ? finalChecks.map(check => check.id) : [])])
      const relevantEvidenceIDs = review.evidenceIDs.filter(id => {
        const item = evidenceByID.get(id)
        return !item || item.taskID !== task.id || item.buildRunID !== build.id || requiredCheckIDs.has(item.checkID)
      })
      const expectedLength = hasFinalEvidence ? taskCurrent.length + finalCurrent.length : taskCurrent.length
      if (relevantEvidenceIDs.length !== expectedLength) throw new StoreError('verification_incomplete')
      const isFreshAcrossAllBuilds = entries.every(other => other.build && review.startedAt >= other.build.startedAt && (!other.build.endedAt || review.startedAt >= other.build.endedAt))
      if (hasFinalEvidence && isFreshAcrossAllBuilds) finalSatisfied = true
      if (isFreshAcrossAllBuilds) {
        for (const check of midFlightTaskChecks) {
          const item = evidence.findLast(entry => entry.taskID === task.id && entry.checkID === check.id && entry.buildRunID === build.id)
          if (valid(item, check) && review.evidenceIDs.includes(item!.id)) midFlightSatisfied.add(check.id)
        }
      }
    }
    if (!finalSatisfied) throw new StoreError('verification_incomplete')
    if (midFlightTaskChecks.some(check => !midFlightSatisfied.has(check.id))) throw new StoreError('verification_incomplete')
  }
  async function listRuns(recordID: string): Promise<RunInfo[]> {
    await get(recordID)
    const runs: RunInfo[] = []; let after: string | undefined
    do {
      const page = await storage.scan({ prefix: `${runPrefix}${recordID}/`, after, limit: 100 })
      runs.push(...page.entries.map(entry => entry.value as RunInfo)); after = page.next
    } while (after)
    return runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.attempt - b.attempt || (a.stage === b.stage ? 0 : a.stage === 'build' ? -1 : 1) || a.id.localeCompare(b.id))
  }
  async function get(id: string): Promise<RecordInfo> {
    const value = await storage.get(prefix + id)
    if (!value) throw new StoreError('not_found')
    return migrate(value)
  }
  async function persist(record: RecordInfo) {
    await storage.set(prefix + record.id, JSON.parse(JSON.stringify(record)))
    const saved = await get(record.id)
    if (saved.revision !== record.revision) throw new StoreError('storage_inconsistent')
    return saved
  }
  function write(id: string, revision: number, apply: (record: RecordInfo) => void | Promise<void>, planRevision?: number) {
    return serialize(async () => {
      const record = await get(id)
      if (planRevision === undefined ? record.revision !== revision : record.planRevision !== planRevision) throw new StoreError('stale_revision', record.revision)
      await apply(record)
      record.revision++
      record.updatedAt = new Date().toISOString()
      return persist(record)
    })
  }
  async function list() {
    const records: RecordInfo[] = []
    let after: string | undefined
    do {
      const page = await storage.scan({ prefix, after, limit: 100 })
      records.push(...page.entries.map(entry => migrate(entry.value)))
      after = page.next
    } while (after)
    return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }
  return {
    limits(values: { maxRunningTasks: number; maxFixCycles: number }) { maxRunningTasks = values.maxRunningTasks; maxFixCycles = values.maxFixCycles },
    get,
    write,
    updatePlanner(id: string, apply: (planner: NonNullable<RecordInfo['plannerSession']>) => void) {
      return serialize(async () => {
        const record = await get(id)
        if (!record.plannerSession) return record
        apply(record.plannerSession)
        return persist(record)
      })
    },
    recordExplorer(id: string, sessionID: string) {
      return serialize(async () => {
        const record = await get(id)
        const trimmed = sessionID.trim()
        if (!trimmed || Array.from(trimmed).length > 200) return record
        const existing = record.explorerSessions ?? []
        if (existing.includes(trimmed) || existing.length >= 100) return record
        record.explorerSessions = [...existing, trimmed]
        return persist(record)
      })
    },
    listRuns,
    listEvidence,
    createEvidence(input: Omit<Evidence, 'id'>) {
      return serialize(async () => { await get(input.recordID); return saveEvidence(input) })
    },
    async recordManual(id: string, revision: number, taskID: string, checkID: string, note: string, permission: () => Promise<void>, guard?: () => void) {
      function eligible(record: RecordInfo) {
        const check = record.checks.find(check => check.id === checkID)
        const task = record.tasks.find(task => task.id === taskID)
        if (!check || check.policy !== 'manual-allowed' || record.phase !== 'interrupted' || record.interruptReason !== `manual verification required: ${check.name}` || task?.status !== 'running' || task.owner?.role !== 'reviewer' || typeof note !== 'string' || !note.trim() || Array.from(note).length > 1000) throw new StoreError('invalid_op')
      }
      const before = await get(id)
      if (before.revision !== revision) throw new StoreError('stale_revision', before.revision)
      eligible(before)
      const runs = await listRuns(id)
      const build = runs.findLast(run => run.taskID === taskID && run.stage === 'build' && run.status === 'reported')
      const latest = (await listEvidence(id)).findLast(item => item.taskID === taskID && item.checkID === checkID && item.buildRunID === build?.id)
      if (!build || latest?.result !== 'unverified') throw new StoreError('invalid_op')
      await permission()
      return serialize(async () => {
        const record = await get(id)
        if (record.revision !== revision) throw new StoreError('stale_revision', record.revision)
        eligible(record)
        const currentBuild = (await listRuns(id)).findLast(run => run.taskID === taskID && run.stage === 'build' && run.status === 'reported')
        if (currentBuild?.id !== build.id) throw new StoreError('verification_incomplete')
        guard?.()
        const now = Date.now()
        await saveEvidence({ recordID: id, taskID, checkID, buildRunID: build.id, result: 'manually verified', source: 'permission-assert', note: note.trim(), screenshots: [], startedAt: now, endedAt: now, durationMs: 0 })
        record.revision++; record.updatedAt = new Date().toISOString()
        return persist(record)
      })
    },
    createRun(input: Omit<RunInfo, 'id'>) {
      return serialize(async () => {
        await get(input.recordID)
        const run = { ...input, id: randomUUID() }
        await storage.set(`${runPrefix}${run.recordID}/${run.id}`, run)
        return run
      })
    },
    updateRun(recordID: string, runID: string, apply: (run: RunInfo) => void) {
      return serialize(async () => {
        const key = `${runPrefix}${recordID}/${runID}`
        const run = await storage.get(key) as RunInfo | undefined
        if (!run) throw new StoreError('not_found')
        apply(run)
        await storage.set(key, JSON.parse(JSON.stringify(run)))
        return run
      })
    },
    create(title: string, sessionID?: string, plannerSession?: RecordInfo['plannerSession']) {
      return serialize(async () => {
        title = title.trim()
        if (!title) throw new StoreError('invalid_op')
        if (Array.from(title).length > 500) throw new StoreError('limit_exceeded')
        const now = new Date().toISOString()
        return persist({ schemaVersion: 3, id: randomUUID(), revision: 1, planRevision: 1, phase: 'draft', title: title.trim(), location,
          ...(sessionID ? { sessionID } : {}), ...(plannerSession ? { plannerSession } : {}), createdAt: now, updatedAt: now, tasks: [], checks: [], approvals: [] })
      })
    },
    list,
    async reconcile() {
      const changed: RecordInfo[] = []
      for (const record of await list()) {
        if (record.phase !== 'running') continue
        try { changed.push(await write(record.id, record.revision, current => { current.phase = 'interrupted'; current.interruptReason = 'server_restart' })) }
        catch (failure) { if (!(failure instanceof StoreError) || failure.code !== 'stale_revision') console.error('Relay record reconciliation failed', record.id, failure) }
      }
      return changed
    },
    async mutate(id: string, revision: number, op: Op) {
      const runs = op.type === 'addCheck' || op.type === 'updateCheck' ? await listRuns(id).catch(() => []) : op.type === 'resume' || op.type === 'retryTasks' ? await listRuns(id) : []
      return write(id, revision, record => {
        if (record.phase === 'completed' || record.phase === 'cancelled') throw new StoreError('invalid_op')
        if (op.type === 'addCheck' || op.type === 'updateCheck' || op.type === 'removeCheck') {
          if (!['draft', 'interrupted'].includes(record.phase)) throw new StoreError('invalid_op')
          const exemptCompletedReviews = () => record.tasks
            .filter(task => task.status === 'completed')
            .map(task => runs.findLast(run => run.taskID === task.id && run.stage === 'review' && run.status === 'reported' && run.report && 'verdict' in run.report && run.report.verdict === 'approve')?.id)
            .filter((runID): runID is string => Boolean(runID))
          if (op.type === 'addCheck') {
            const check = structuredClone(op.check)
            delete check.exemptReviewIDs
            validateCheck(check)
            if (check.cwd !== undefined) check.cwd = check.cwd.trim()
            if (record.checks.some(existing => existing.id === check.id || existing.name.trim() === check.name.trim())) throw new StoreError('invalid_op')
            if (record.checks.length >= 20) throw new StoreError('limit_exceeded')
            if (checkScope(check) === 'task' && check.policy !== 'not-applicable') {
              const exempt = exemptCompletedReviews()
              if (exempt.length) check.exemptReviewIDs = exempt
            }
            record.checks.push(check)
          } else if (op.type === 'updateCheck') {
            const index = record.checks.findIndex(check => check.id === op.checkID)
            if (index < 0 || !op.patch || typeof op.patch !== 'object' || Array.isArray(op.patch)) throw new StoreError('invalid_op')
            const keys = Object.keys(op.patch)
            if (keys.some(key => !CHECK_PATCH_KEYS.includes(key)) || !keys.some(key => (op.patch as Record<string, unknown>)[key] !== undefined)) throw new StoreError('invalid_op')
            const next = structuredClone(record.checks[index])
            delete next.exemptReviewIDs
            if (op.patch.name !== undefined) next.name = op.patch.name
            if (op.patch.command !== undefined) next.command = op.patch.command
            if (op.patch.cwd !== undefined) {
              if (op.patch.cwd === null) delete next.cwd
              else next.cwd = op.patch.cwd
            }
            if (op.patch.adapter !== undefined) {
              next.adapter = op.patch.adapter
              if (next.adapter !== 'playwright') delete next.screenshotDir
            }
            if (op.patch.policy !== undefined) next.policy = op.patch.policy
            if (op.patch.scope !== undefined) next.scope = op.patch.scope
            if (op.patch.preflight !== undefined) next.preflight = op.patch.preflight
            if (op.patch.reason !== undefined) {
              if (op.patch.reason === null) delete next.reason
              else next.reason = op.patch.reason
            }
            validateCheck(next)
            if (next.cwd !== undefined) next.cwd = next.cwd.trim()
            if (record.checks.some((existing, i) => i !== index && existing.name.trim() === next.name.trim())) throw new StoreError('invalid_op', undefined, `Invalid check name: "${next.name.trim()}" is already used in this record.`)
            if (checkScope(next) === 'task' && next.policy !== 'not-applicable') {
              const exempt = exemptCompletedReviews()
              if (exempt.length) next.exemptReviewIDs = exempt
            }
            record.checks[index] = next
          } else {
            const index = record.checks.findIndex(check => check.id === op.checkID)
            if (index < 0) throw new StoreError('invalid_op')
            record.checks.splice(index, 1)
          }
          record.planRevision++; record.phase = 'draft'; delete record.interruptReason
        } else if (op.type === 'addTask' && typeof op.title === 'string' && op.title.trim()) {
          if (!['draft', 'approved', 'interrupted'].includes(record.phase)) throw new StoreError('invalid_op')
          if (Array.from(op.title.trim()).length > 2000 || record.tasks.length >= 200) throw new StoreError('limit_exceeded')
          const scoped = validateAllowedPaths(op.allowedPaths)
          if (!scoped.ok) throw new StoreError(scoped.code, undefined, scoped.message)
          record.tasks.push({ id: randomUUID(), title: op.title.trim(), status: 'pending', fixCycles: 0, ...(scoped.paths ? { allowedPaths: scoped.paths } : {}), updatedAt: new Date().toISOString() })
          record.planRevision++; record.phase = 'draft'; delete record.interruptReason
        } else if (op.type === 'updateTaskScope') {
          if (!['draft', 'approved', 'interrupted'].includes(record.phase)) throw new StoreError('invalid_op')
          const task = record.tasks.find(task => task.id === op.taskID)
          if (!task) throw new StoreError('invalid_op')
          const scoped = op.allowedPaths?.length ? validateAllowedPaths(op.allowedPaths) : { ok: true as const, paths: undefined }
          if (!scoped.ok) throw new StoreError(scoped.code, undefined, scoped.message)
          if (scoped.paths) task.allowedPaths = scoped.paths
          else delete task.allowedPaths
          task.updatedAt = new Date().toISOString()
          record.planRevision++; record.phase = 'draft'; delete record.interruptReason
        } else if (op.type === 'setTaskStatus' && statuses.includes(op.status)) {
          if (['running'].includes(record.phase)) throw new StoreError('invalid_op')
          const task = record.tasks.find(task => task.id === op.taskID)
          if (!task) throw new StoreError('invalid_op')
          if (op.status === 'running') {
            if (record.phase !== 'running' || !task.owner || task.status === 'running') throw new StoreError('invalid_op')
            if (record.tasks.filter(task => task.status === 'running').length >= maxRunningTasks) throw new StoreError('limit_exceeded')
          }
          if (task.status === 'running' && op.status === 'pending') {
            if (task.fixCycles >= maxFixCycles) throw new StoreError('limit_exceeded')
            task.fixCycles++
          }
          if (task.status === 'blocked' && op.status === 'pending') {
            task.fixCycles = 0
            delete task.owner
          }
          task.status = op.status; task.updatedAt = new Date().toISOString()
        } else if (op.type === 'retryTasks') {
          const deadlockedRunning = record.phase === 'running' && !record.tasks.some(task => task.status === 'running')
          if (record.phase !== 'interrupted' && record.phase !== 'approved' && !deadlockedRunning) throw new StoreError('invalid_op')
          if (!isApproved(record, 'plan')) throw new StoreError('approval_required')
          if (op.hint !== undefined) {
            if (typeof op.hint !== 'string') throw new StoreError('invalid_op')
            if (Array.from(op.hint.trim()).length > 1000) throw new StoreError('limit_exceeded')
          }
          const hint = op.hint?.trim() || undefined
          const targets = op.taskID !== undefined
            ? record.tasks.filter(task => task.id === op.taskID && task.status === 'blocked')
            : record.tasks.filter(task => task.status === 'blocked')
          if (!targets.length) throw new StoreError('invalid_op')
          const now = new Date().toISOString()
          for (const task of targets) {
            task.status = 'pending'; if (!runs.findLast(run => run.taskID === task.id)?.modelFailure) task.fixCycles = 0; delete task.owner
            if (hint) task.retryHint = hint
            else delete task.retryHint
            task.updatedAt = now
          }
          delete record.interruptReason
          record.phase = 'running'
        } else if (op.type === 'assignTask') {
          if (record.phase === 'running') throw new StoreError('invalid_op')
          const task = record.tasks.find(task => task.id === op.taskID)
          if (!task || task.status === 'running' || !op.owner || !['planner', 'builder', 'reviewer'].includes(op.owner.role) || (op.owner.sessionID !== undefined && (typeof op.owner.sessionID !== 'string' || !op.owner.sessionID.trim()))) throw new StoreError('invalid_op')
          if (op.owner.sessionID !== undefined && Array.from(op.owner.sessionID.trim()).length > 200) throw new StoreError('limit_exceeded')
          task.owner = { role: op.owner.role, ...(op.owner.sessionID ? { sessionID: op.owner.sessionID.trim() } : {}) }; task.updatedAt = new Date().toISOString()
        } else if (Object.hasOwn(transitions, op.type)) {
          const action = op.type as PhaseAction
          if (!(transitions[action] as readonly Phase[]).includes(record.phase)) throw new StoreError('invalid_op')
          if ((action === 'start' || action === 'resume') && !isApproved(record, 'plan')) throw new StoreError('approval_required')
          if (action === 'complete' && (!record.tasks.length || !record.tasks.every(task => task.status === 'completed'))) throw new StoreError('invalid_op')
          if (['complete'].includes(action)) throw new StoreError('approval_required')
          const shouldUnblock = action === 'start' || (action === 'resume' && !record.tasks.some(task => task.status === 'pending' || task.status === 'running'))
          if (shouldUnblock || action === 'resume') {
            const blocked = record.tasks.filter(task => task.status === 'blocked' && (shouldUnblock || runs.findLast(run => run.taskID === task.id)?.modelFailure))
            if (blocked.length) {
              const now = new Date().toISOString()
              for (const task of blocked) {
                task.status = 'pending'; if (!runs.findLast(run => run.taskID === task.id)?.modelFailure) task.fixCycles = 0; delete task.owner; task.updatedAt = now
              }
            }
          }
          if (op.type === 'cancel' && op.cancelReason !== undefined) {
            if (record.phase !== 'draft' || !op.cancelReason.trim()) throw new StoreError('invalid_op')
            if (Array.from(op.cancelReason.trim()).length > 500) throw new StoreError('limit_exceeded')
            record.cancelReason = op.cancelReason.trim()
          }
          if (op.type === 'interrupt') {
            if (typeof op.reason !== 'string' || !op.reason.trim()) throw new StoreError('invalid_op')
            if (Array.from(op.reason.trim()).length > 500) throw new StoreError('limit_exceeded')
            record.interruptReason = op.reason.trim()
          } else delete record.interruptReason
          record.phase = action === 'start' || action === 'resume' ? 'running' : action === 'interrupt' ? 'interrupted' : action === 'complete' ? 'completed' : 'cancelled'
        } else throw new StoreError('invalid_op')
      })
    },
    async signOff(id: string, revision: number, permission: () => Promise<void>, guard?: () => void) {
      const before = await get(id)
      if (before.revision !== revision) throw new StoreError('stale_revision', before.revision)
      if (before.phase !== 'running' || !before.tasks.length || !before.tasks.every(task => task.status === 'completed')) throw new StoreError('invalid_op')
      await verification(before)
      await permission()
      return write(id, revision, async record => {
        if (record.phase !== 'running' || !record.tasks.length || !record.tasks.every(task => task.status === 'completed')) throw new StoreError('invalid_op')
        await verification(record)
        guard?.()
        record.phase = 'completed'
      })
    },
    async approve(id: string, revision: number, permission: () => Promise<void>, guard?: () => void) {
      const before = await get(id)
      if (before.phase !== 'draft') throw new StoreError('invalid_op')
      if (before.revision !== revision) throw new StoreError('stale_revision', before.revision)
      await permission()
      return write(id, revision, record => {
        if (record.phase !== 'draft') throw new StoreError('invalid_op')
        guard?.()
        record.approvals.push({ kind: 'plan', revision, planRevision: record.planRevision, approvedAt: new Date().toISOString(), source: 'permission-assert' })
        if (record.phase === 'draft') record.phase = 'approved'
      }, before.planRevision)
    },
  }
}
