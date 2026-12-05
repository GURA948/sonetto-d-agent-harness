/**
 * pi-durable--context.compaction · async boundary compaction on the DSH seam
 * (zero host patch, G3-safe).
 *
 * Upstream reference: earendil-works/pi @ 69a6993486acee850d14a4a1547daa4a167228ad
 * (MIT), packages/durable/src/harness/compaction.ts (background summarization)
 * and generation.ts:520-538 (advance / block conditions). The upstream background
 * summary returns AFTER the surface changed and is rejected by the host's
 * SurfaceChangedError (0/8 landed). This port keeps the durable two-step idea but
 * publishes ONLY inside an open turn:
 *
 *   - turn/end : measure pressure, select a safe range, STAGE a candidate to a
 *                durable file ledger (no compaction transaction opened).
 *   - next agent/pre-step : re-read the candidate, verify the staged seqs are
 *                still on the surface (anchor valid), then compactRegion opens
 *                and closes compaction/start..end INSIDE this pre-step. The lock
 *                never spans turn/end -> turn/start (G3 satisfied, no patch).
 *   - anchor invalid (seqs gone) : drop the candidate, keep new messages.
 *   - provider overflow : one recovery compaction via the host engine, retry.
 *
 * Reused unchanged from the host: BasicCompactionEngine transaction, summarizer,
 * shrink/staleness check, lock, durable compaction/* events, replacement node.
 * Ported: the two-step stage/publish scheduling and a transparent file ledger
 * (avoids the async storage-domain candidate-read pitfall).
 *
 * @module pi-durable-context-compaction
 */

import { loadSdkPackage } from '../sdk-packages.mjs'

const { BasicCompactionEngine } = await loadSdkPackage('dsh-compaction-basic')
const { toolPairingBalancedBefore } = await loadSdkPackage('dsh-compaction')
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import fs from 'node:fs'
import path from 'node:path'

export const name = 'pi-durable-context-compaction'
export const inject = [...BasicCompactionEngine.inject, 'agents', 'toolResultPruner']

const TAG = 'pi-durable compaction'

/** Host range selection copy (built package exposes no subpath): start after a
 * system head, retain a priced recent tail, never split a tool-call/result pair. */
function selectCompactableRange(session, measurement, retainTokens) {
  const pricedNodes = measurement.nodes
  if (pricedNodes.length === 0) return null
  const surfaceNodes = session.surface.nodes
  if (surfaceNodes.length !== pricedNodes.length
    || surfaceNodes.some((seq, index) => seq !== pricedNodes[index]?.seq)) {
    throw new Error('pi-durable-compaction: token-meter surface does not match session surface')
  }
  const head = session.eventAt(surfaceNodes[0])
  const firstIdx = head?.type === 'system/message' ? 1 : 0
  let accumulated = 0
  let keepFromIdx = pricedNodes.length
  for (let index = pricedNodes.length - 1; index >= 0; index -= 1) {
    accumulated += pricedNodes[index].tokens
    keepFromIdx = index
    if (accumulated >= retainTokens) break
  }
  if (keepFromIdx <= firstIdx) return null
  while (keepFromIdx > firstIdx) {
    if (toolPairingBalancedBefore(session, surfaceNodes[keepFromIdx])) break
    keepFromIdx -= 1
  }
  if (keepFromIdx <= firstIdx) return null
  return { start: surfaceNodes[firstIdx], end: surfaceNodes[keepFromIdx - 1] }
}

export class PiDurableCompactionEngine extends BasicCompactionEngine {
  static inject = inject

  constructor(ctx, config = {}) {
    const {
      ledger_file, triggerRatio, retainTokens, contextWindow, eagerStage,
      ...basic
    } = config
    super(ctx, { ...basic, auto: false })
    this.ledgerFile = typeof ledger_file === 'string' && ledger_file.length > 0
      ? ledger_file
      : undefined
    if (!this.ledgerFile) throw new Error('An isolated assistant compaction ledger is required.')
    this.overflowTurns = new WeakMap()
    this.triggerRatio = Number.isFinite(triggerRatio) && triggerRatio > 0 ? triggerRatio : 0.2
    this.retainTokens = Number.isInteger(retainTokens) ? retainTokens : 2000
    this.contextWindow = Number.isInteger(contextWindow) ? contextWindow : undefined
    if (!this.contextWindow) throw new Error('Assistant compaction requires the configured model capacity.')
    this.eagerStage = eagerStage === true
    fs.mkdirSync(path.dirname(this.ledgerFile), { recursive: true, mode: 0o700 })
    this.registerScheduling()
  }

  log(message, level = 'info') {
    const line = `${TAG}: ${message}`
    try { level === 'warn' ? this.ctx.logger.warn(line) : this.ctx.logger.info(line) } catch {}

  }

  readLedger() {
    try { return JSON.parse(fs.readFileSync(this.ledgerFile, 'utf8')) } catch { return {} }
  }
  writeLedger(obj) {
    const draft = this.ledgerFile + '.tmp'
    fs.writeFileSync(draft, JSON.stringify(obj), { mode: 0o600 })
    fs.renameSync(draft, this.ledgerFile)
  }

  baselineOf(ledger, sessionId) {
    return Number(ledger[sessionId]?.baseline_tokens ?? 0)
  }

  dueNow(agent, window) {
    if (!Number.isInteger(window) || window <= 0) return { due: false, reason: 'no-window' }
    const measurement = this.ctx.tokenMeter.measure(agent.session)
    const ledger = this.readLedger()
    const baseline = this.baselineOf(ledger, String(agent.session.id))
    const increment = Math.ceil(window * this.triggerRatio)
    return { due: measurement.totalTokens >= baseline + increment, window, baseline, increment, total: measurement.totalTokens }
  }

  /** Stage one candidate at turn end; never opens a compaction transaction. */
  stageCandidate(agent) {
    const key = String(agent.session.id)
    const due = this.dueNow(agent, this.contextWindow)
    if (!due.due) { this.log(`stage skip session=${key} reason=${due.reason ?? 'below-threshold'} L=${due.total ?? '?'} B=${due.baseline ?? '?'} +${due.increment ?? '?'}`); return }
    // NOTE: pruning is NOT done here. turn/end has no open turn; a surface write
    // here lands outside a turn and corrupts the session log. The pruner runs at
    // agent/pre-step (inside an open turn) instead, so by turn/end the surface is
    // already pruned and the staged anchor is stable.
    const measurement = this.ctx.tokenMeter.measure(agent.session)
    const range = selectCompactableRange(agent.session, measurement, this.retainTokens)
    if (range === null) { this.log(`stage skip session=${key} reason=no-safe-range surface=${agent.session.surface.nodes.length}`); return }
    const ledger = this.readLedger()
    ledger[key] = {
      ...(ledger[key] || {}),
      session_id: key,
      start_seq: range.start,
      end_seq: range.end,
      staged_at: Date.now(),
      total_tokens: due.total,
      baseline_tokens: due.baseline,
      increment_tokens: due.increment,
      window_tokens: due.window,
      surface_len: agent.session.surface.nodes.length,
    }
    this.writeLedger(ledger)
    this.log(`STAGED candidate session=${key} seqs=${range.start}-${range.end} L=${due.total} B=${due.baseline} D=${due.increment} W=${due.window}`)
  }

  /** Publish a staged candidate when the staged seqs are still on the surface. */
  async publishCandidate(agent, signal) {
    const key = String(agent.session.id)
    const ledger = this.readLedger()
    const candidate = ledger[key]
    if (candidate === undefined || candidate.start_seq === undefined) { return null }
    const surface = agent.session.surface.nodes
    const present = new Set(surface)
    if (!present.has(candidate.start_seq) || !present.has(candidate.end_seq)) {
      delete ledger[key]
      this.writeLedger(ledger)
      this.log(`DROPPED candidate session=${key} seqs=${candidate.start_seq}-${candidate.end_seq} no longer on surface; keeping new messages`)
      return null
    }
    const result = await this.compactRegion(candidate.start_seq, candidate.end_seq, agent, signal)
    delete ledger[key]
    const after = this.ctx.tokenMeter.measure(agent.session)
    ledger[key] = { session_id: key, baseline_tokens: after.totalTokens, updated_at: Date.now() }
    this.writeLedger(ledger)
    this.log(`PUBLISHED compaction=${String(result.compactionId)} session=${key} seqs=${result.shadowedRange.start}-${result.shadowedRange.end} nodes=${result.shadowedSeqs.length} shadowedTokens=${result.shadowedTokenCount} L_after=${after.totalTokens}`)
    return result
  }

  registerScheduling() {
    const ctx = this.ctx
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end') return
      const agent = ctx.get('agents')?.get(session.id)
      if (agent === undefined) return
      try { this.stageCandidate(agent) } catch (error) { this.log(`stage failed: ${String(error)}`, 'warn') }
    })
    ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      if (!signal.aborted) {
        try {
          // Pruner call-back INSIDE an open turn (surface writes are turn-scoped).
          // Idempotent: already-pruned nodes are untouched, so a candidate staged
          // at the prior turn/end keeps a valid anchor.
          const pruner = this.ctx.get('toolResultPruner')
          if (pruner !== undefined) {
            try { pruner.pruneSession(agent.session) } catch (e) { this.log(`pre-step prune failed: ${String(e)}`, 'warn') }
          }
          if (this.eagerStage) this.stageCandidate(agent)
          await this.publishCandidate(agent, signal)
        } catch (error) {
          this.log(`pre-step compaction failed: ${String(error)}; continuing the turn`, 'warn')
        }
      }
      return next()
    })
    ctx.on('agent/request-error', async ({ agent, turn, failure, signal }, next) => {
      if (failure?.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted || this.overflowTurns.get(agent) === turn) return next()
      this.overflowTurns.set(agent, turn)
      try {
        const result = await super.compactIfNeeded(agent, 'context-overflow', signal)
        if (result !== null) {
          const after = this.ctx.tokenMeter.measure(agent.session)
          const ledger = this.readLedger()
          ledger[String(agent.session.id)] = { session_id: String(agent.session.id), baseline_tokens: after.totalTokens, updated_at: Date.now() }
          this.writeLedger(ledger)
          this.log(`overflow recovery compaction=${String(result.compactionId)} nodes=${result.shadowedSeqs.length} L_after=${after.totalTokens}`)
          return { kind: 'retry' }
        }
      } catch (error) {
        this.log(`overflow recovery failed: ${String(error)}; preserving provider error`, 'warn')
      }
      return next()
    })
  }
}

export default PiDurableCompactionEngine