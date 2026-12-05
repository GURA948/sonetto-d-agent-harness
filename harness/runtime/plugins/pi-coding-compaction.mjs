/**
 * pi-coding--context.compaction · Pi Coding Agent compaction policy on the DSH
 * compaction seam.
 *
 * Upstream: earendil-works/pi @ 69a6993486acee850d14a4a1547daa4a167228ad (MIT),
 * packages/coding-agent/src/core/compaction/compaction.ts:
 *   - `shouldCompact(contextTokens, contextWindow, settings)` (267):
 *       `contextTokens > contextWindow - settings.reserveTokens`
 *     — the synchronous threshold trigger used in-turn by the coding agent.
 *   - `CompactionSettings` (122): `reserveTokens: 16384` default, plus
 *     `keepRecentTokens` for the retained tail.
 *   - `findProjectedCutPoint` (789), `compact` (952), `completeSummarization`
 *     (618): projected cut selection, summary generation with retries, and the
 *     `CompactionEntry { summary, firstKeptEntryId, tokensBefore }` artifact.
 *   - `packages/coding-agent/src/core/agent-session.ts` `_runAutoCompaction`
 *     (3267) with reason `"threshold" | "overflow"`: threshold compaction runs
 *     synchronously before the next assistant response (the user waits), and
 *     provider overflow forces one recovery compaction.
 *
 * What is ported vs reused
 * ------------------------
 * Reused unchanged from the host (so the comparison isolates the trigger policy):
 * the compaction transaction, summary model call, shrink check, surface
 * staleness check, lock, durable `compaction/*` events and the replacement node.
 * Ported: Pi's threshold rule (`contextWindow - reserveTokens`, not a window
 * fraction), the strict `>` comparison, Pi's default `reserveTokens`, the
 * synchronous pre-step placement (the step waits, matching Pi's in-turn
 * compaction), the overflow recovery retry budget, and the `tokensBefore`
 * observation recorded on every trigger.
 *
 * Known difference (recorded in README + matrix row): the cut-point /
 * retained-tail algorithm stays DSH's `selectCompactableRange` (retain budget in
 * tokens). Pi's `findProjectedCutPoint` walks the projected entry path with its
 * own `keepRecentTokens` rule; that exact algorithm is not ported here.
 *
 * @module pi-coding-context-compaction
 */

import { loadSdkPackage } from '../sdk-packages.mjs'

const { BasicCompactionEngine } = await loadSdkPackage('dsh-compaction-basic')
const { ManualCompactionError } = await loadSdkPackage('dsh-compaction')
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'

/** Pi Coding Agent `CompactionSettings` defaults (compaction.ts:122). */
export const PI_CODING_RESERVE_TOKENS = 16_384
export const PI_CODING_KEEP_RECENT_TOKENS = 20_000

const TAG = 'pi-coding compaction'

/** Fields the host `BasicCompactionEngine` declares and validates. */
const NATIVE_CONFIG_KEYS = new Set([
  'thresholdRatio',
  'headroomTokens',
  'retainRatio',
  'retainTokens',
  'summarizationProvider',
  'summarizationModel',
  'maxTokens',
  'compactionRetries',
  'maxOverflowRetries',
  'modelPolicies',
])

/** Keep only the host engine's declared configuration keys. */
function nativeConfigOf(config) {
  const forwarded = {}
  for (const key of Object.keys(config)) {
    if (NATIVE_CONFIG_KEYS.has(key)) forwarded[key] = config[key]
  }
  return forwarded
}

/**
 * Pi's `shouldCompact`: compact when the projected context exceeds the window
 * minus the reserved answer budget. Strict `>` matches the upstream rule.
 * @param projectedTokens - measured request pressure for the routed header.
 * @param contextWindow - routed model capacity in tokens.
 * @param reserveTokens - room Pi keeps free for the answer.
 * @returns true when Pi would compact before the next assistant response.
 */
export function piCodingShouldCompact(projectedTokens, contextWindow, reserveTokens) {
  return projectedTokens > contextWindow - reserveTokens
}

/**
 * Pi Coding Agent synchronous compaction policy over the DSH seam.
 *
 * Automatic pressure becomes Pi's window-minus-reserve trigger, evaluated
 * inline at `agent/pre-step` (the step waits, as in Pi). Context overflow keeps
 * one recovery attempt, matching `_runAutoCompaction(reason: 'overflow')`.
 */
export class PiCodingCompactionEngine extends BasicCompactionEngine {
  static inject = [...BasicCompactionEngine.inject, 'toolResultPruner']

  constructor(ctx, config = {}) {
    // The base class's own ratio-based automatic policy is disabled: this
    // subclass installs Pi's threshold policy instead. Summarization, retention,
    // shrink-check and retry settings still come from the base.
    super(ctx, { ...nativeConfigOf(config), auto: false })
    this.piConfig = {
      auto: config.auto ?? true,
      reserveTokens: config.reserveTokens ?? PI_CODING_RESERVE_TOKENS,
      keepRecentTokens: config.keepRecentTokens ?? PI_CODING_KEEP_RECENT_TOKENS,
      // Deployment control: price the route as this many tokens so a small,
      // reproducible budget exercises the same policy on a 1M-token model.
      contextWindowOverride: config.contextWindowOverride,
    }
    /** Overflow recovery attempts already spent, per agent. */
    this.overflowRetries = new WeakMap()
    /** Cached context windows by `provider/model`. */
    this.contextWindows = new Map()
    if (this.piConfig.auto) this.#registerPiPolicy()
  }

  /** Install Pi's synchronous in-turn policy and overflow recovery. */
  #registerPiPolicy() {
    const { ctx } = this

    ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      if (!signal.aborted) {
        try {
          const decision = await this.#piPressure(agent, signal)
          if (decision.result !== null) {
            this.#log(
              `compacted before step (tokensBefore=${decision.tokensBefore}, `
              + `threshold=${decision.threshold}); shadowed ${decision.result.shadowedSeqs.length} nodes`,
            )
          } else if (decision.qualified) {
            this.#log(`trigger qualified (tokensBefore=${decision.tokensBefore}, threshold=${decision.threshold}) but no safe range`)
          } else if (decision.noRoute) {
            this.#log('no routed request header yet; trigger check skipped')
          } else {
            this.#log(`below threshold (tokensBefore=${decision.tokensBefore}, threshold=${decision.threshold})`)
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.#log(`failed: ${message}; continuing the turn`, 'warn')
        }
      }
      return next()
    })

    // Pi compacted on provider overflow as well; the host retry action is how a
    // DSH plugin can continue the step after the recovery compaction lands.
    ctx.on('agent/request-error', async ({ agent, turn, failure, signal }, next) => {
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      const prior = this.overflowRetries.get(agent)
      const retries = prior?.turn === turn ? prior.count : 0
      if (retries >= this.config.maxOverflowRetries) return next()
      this.overflowRetries.set(agent, { turn, count: retries + 1 })
      try {
        const result = await super.compactIfNeeded(agent, 'context-overflow', signal)
        if (result === null) return next()
        this.#log('overflow recovery compacted; retrying the step')
        return { kind: 'retry' }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.#log(`overflow recovery failed: ${message}; preserving the request error`, 'warn')
        return next()
      }
    })
  }

  /** Prefixed log line mirrored to stderr so headless run logs keep it. */
  #log(message, level = 'info') {
    const line = `${TAG}: ${message}`
    if (level === 'warn') this.ctx.logger.warn(line)
    else this.ctx.logger.info(line)

  }

  /**
   * Evaluate Pi's threshold and run one synchronous compaction when it holds.
   *
   * DSH still checks its pressure budget after Pi's gate and owns pruning,
   * retention and the durable summary transaction. Overflow recovery uses a
   * separate host entry without the normal pressure threshold.
   * @param agent - agent whose routed pressure is measured.
   * @param signal - step cancellation.
   * @returns whether Pi's gate held, the observed `tokensBefore`, the threshold
   *   and the committed result (null when nothing compactable).
   */
  async #piPressure(agent, signal) {
    const header = agent.session.requestHeader()
    if (header === undefined || header.config.provider === '' || header.config.model === '') {
      return { qualified: false, tokensBefore: 0, threshold: 0, result: null, noRoute: true }
    }
    const measured = this.ctx.tokenMeter.measure(agent.session, header)
    const contextWindow = await this.#contextWindow(header, signal)
    if (contextWindow === undefined) {
      return { qualified: false, tokensBefore: measured.totalTokens, threshold: 0, result: null }
    }
    const threshold = contextWindow - this.piConfig.reserveTokens
    const qualified = piCodingShouldCompact(measured.totalTokens, contextWindow, this.piConfig.reserveTokens)
    if (!qualified || threshold <= 0) {
      return { qualified, tokensBefore: measured.totalTokens, threshold, result: null }
    }
    const result = await super.compactIfNeeded(agent, 'pressure', signal)
    return { qualified, tokensBefore: measured.totalTokens, threshold, result }
  }

  /** Resolve the route's capacity, honoring the deployment override. */
  async #contextWindow(header, signal) {
    if (this.piConfig.contextWindowOverride !== undefined) return this.piConfig.contextWindowOverride
    const { provider, model } = header.config
    const key = `${provider}/${model}`
    const cached = this.contextWindows.get(key)
    if (cached !== undefined) return cached
    const llm = this.ctx.get('llm')
    if (llm === undefined) return undefined
    const info = await llm.resolveModelInfo(provider, model, signal)
    const window = info.context?.contextWindow
    if (window !== undefined) this.contextWindows.set(key, window)
    return window
  }

  /**
   * Automatic pressure is Pi's gate at the step boundary; inherited overflow
   * recovery stays available for callers that ask for it explicitly.
   * @param agent - measured agent.
   * @param trigger - pressure or context overflow.
   * @param signal - cancellation.
   * @returns the committed result, or null when Pi's gate does not hold.
   */
  async compactIfNeeded(agent, trigger, signal) {
    if (trigger === 'pressure') {
      return (await this.#piPressure(agent, signal)).result
    }
    return super.compactIfNeeded(agent, trigger, signal)
  }

  /**
   * Manual compaction stays blocking; failures are normalized to the seam's
   * classified error contract (Pi's `completeSummarization` retry semantics are
   * inherited from the base engine).
   * @param agent - idle agent.
   * @param signal - request cancellation.
   * @param sourceCommandId - initiating command identity.
   * @returns the committed result or null.
   */
  async compactNow(agent, signal, sourceCommandId) {
    try {
      return await super.compactNow(agent, signal, sourceCommandId)
    } catch (error) {
      if (error instanceof ManualCompactionError) throw error
      throw new ManualCompactionError('summary', `${TAG} manual compaction failed`, { cause: error })
    }
  }
}

export default PiCodingCompactionEngine
