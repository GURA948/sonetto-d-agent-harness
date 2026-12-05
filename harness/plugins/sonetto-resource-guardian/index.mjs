/**
 * DSH 0.2.2-rc.5 Cordis plugin: read-only resource guardian tools.
 * Disabled by default in cordis.patch.yml. Trusted host inputs (lease ledger,
 * task counts) arrive only through plugin options, never tool arguments.
 * @module @deepseek-ai/dsh-sonetto-resource-guardian
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createGuardian } from './guardian.mjs'
import { loadFacts } from './facts.mjs'

export const name = 'sonetto-resource-guardian'
export const inject = ['tools']

const render = (_args, value) => [{ type: 'text', text: value }]

export function apply(ctx, config = {}) {
  const host = config.host ?? {}
  const readFacts = typeof host.factsFile === 'string' ? () => loadFacts(host.factsFile) : undefined
  const tasks = host.tasks ?? (readFacts === undefined ? undefined : () => readFacts()?.tasks)
  const leases = host.leases ?? (readFacts === undefined ? undefined : () => readFacts()?.leases)
  const guardian = createGuardian({ config: config.settings ?? {}, tasks, leases })
  const register = (toolName, description, run) => ctx.tools.register(defineTool({
    name: toolName,
    description,
    parameters: {},
    output: { schema: { type: 'string' }, render },
    async execute(_args, exec) {
      exec.signal?.throwIfAborted?.()
      return JSON.stringify(await run(exec), null, 2)
    },
  }))
  register('check_resources',
    'Read-only Linux resource check: disk and inode usage for the configured mounts, MemAvailable and Swap, plus host-reported task counts when the host supplies trustworthy data. Missing mounts, unreadable data and non-Linux hosts report unknown/unsupported, never healthy. Returns a pure admission decision with independent gates: allowLarge for large new work, allowNecessary for necessary work, allowNonEssential for ordinary work. A large task needs allowLarge even when it is necessary. It never pauses, kills or alters anything.',
    exec => guardian.check(exec.signal))
  register('diagnose_resources',
    'Bounded read-only diagnosis. Only level ok returns performed=false; non-Linux hosts return unsupported without scanning. Warn, severe, emergency and unknown inspect only operator-configured directories (bounded depth/entries/deadline, same-device only, apparent bytes) and rank processes by VmRSS from /proc/<pid>/status; it never reads argv/environ/cmdline or scans the whole disk, and never cleans anything.',
    exec => guardian.diagnose(exec.signal))
  register('cleanup_resources',
    'PREVIEW ONLY. Lists cleanup candidates supplied by a trusted host lease ledger after checking settled state, no active/pending recovery lease, private scratch-root containment, protection roots and symlink/cross-root boundaries. Takes no path or PID arguments, never deletes, stops or replays anything, and reports ledger-not-connected when no trusted ledger is wired.',
    exec => guardian.cleanup(exec.signal))
}
