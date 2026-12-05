/**
 * Sonetto resource guardian: pure Linux sampling, admission policy, bounded
 * diagnosis and preview-only cleanup classification. Never kills, deletes,
 * pauses or reschedules. Mounts, scratch roots, task counts and lease
 * candidates come from the host, never from model/tool arguments.
 * @module @deepseek-ai/dsh-sonetto-resource-guardian/guardian
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
export const THRESHOLDS = Object.freeze({
  diskUsed: Object.freeze({ warn: 0.8, severe: 0.9, emergency: 0.95 }),
  memAvailable: Object.freeze({ warn: 0.2, severe: 0.1, emergency: 0.05 }),
})
const RANK = Object.freeze({ ok: 0, warn: 1, unknown: 2, severe: 3, emergency: 4 })
const isAbs = value => typeof value === 'string' && value.length > 0 && !value.includes('\0') && path.isAbsolute(value)
const errCode = error => (typeof error?.code === 'string' ? error.code : 'error')
export function throwIfAborted(signal) {
  if (signal?.aborted !== true) return
  throw Object.assign(new Error('resource guardian operation aborted'), { name: 'AbortError' })
}
const intIn = (value, fallback, min, max) => (Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback)
function rootsIn(value, fallback, field) {
  const defaults = fallback.map(item => path.resolve(item))
  if (value === undefined) return defaults
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array of absolute paths`)
  const roots = []
  for (const item of value) {
    if (!isAbs(item)) throw new TypeError(`${field} must contain absolute paths only`)
    const resolved = path.resolve(item)
    if (!roots.includes(resolved)) roots.push(resolved)
  }
  return roots.length === 0 ? defaults : roots
}
export function normalizeConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('guardian config must be an object')
  const diagnose = raw.diagnose ?? {}, cleanup = raw.cleanup ?? {}
  const scratchRoots = rootsIn(cleanup.scratchRoots, [], 'cleanup.scratchRoots')
  for (const root of scratchRoots) if (root === path.parse(root).root) throw new TypeError('cleanup.scratchRoots must not be a volume root')
  return Object.freeze({
    mounts: rootsIn(raw.mounts, ['/'], 'mounts'),
    diagnose: Object.freeze({
      directories: rootsIn(diagnose.directories, [], 'diagnose.directories').slice(0, 10),
      maxEntries: intIn(diagnose.maxEntries, 2000, 1, 50000), maxDepth: intIn(diagnose.maxDepth, 4, 0, 12),
      processLimit: intIn(diagnose.processLimit, 5, 1, 20), processScanCap: intIn(diagnose.processScanCap, 1024, 1, 8192),
      deadlineMs: intIn(diagnose.deadlineMs, 3000, 50, 10000),
    }),
    cleanup: Object.freeze({
      scratchRoots,
      protectedRoots: rootsIn(cleanup.protectedRoots, [], 'cleanup.protectedRoots'),
      maxCandidates: intIn(cleanup.maxCandidates, 20, 1, 100), maxEntries: intIn(cleanup.maxEntries, 50, 1, 200),
    }),
  })
}
/** Parse /proc/meminfo; bytes stay raw so thresholds compare unrounded ratios. */
export function parseMeminfo(text) {
  if (typeof text !== 'string' || text.length === 0) return { status: 'unknown', reason: 'empty' }
  const fields = {}
  for (const line of text.split('\n')) {
    const match = /^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+)(?:\s+kB)?\s*$/.exec(line.trim())
    if (match !== null) fields[match[1]] = Number(match[2]) * 1024
  }
  if (![fields.MemTotal, fields.MemAvailable].every(value => Number.isSafeInteger(value))) return { status: 'unknown', reason: 'missing-memory-fields' }
  if (fields.MemTotal <= 0 || fields.MemAvailable < 0 || fields.MemAvailable > fields.MemTotal) return { status: 'unknown', reason: 'inconsistent-memory-fields' }
  let swap
  if (!Number.isSafeInteger(fields.SwapTotal)) swap = { status: 'unknown', reason: 'missing-swap-fields' }
  else if (fields.SwapTotal === 0) swap = { status: 'absent', totalBytes: 0, freeBytes: 0 }
  else if (!Number.isSafeInteger(fields.SwapFree) || fields.SwapFree < 0 || fields.SwapFree > fields.SwapTotal) swap = { status: 'unknown', reason: 'inconsistent-swap-fields' }
  else swap = { status: 'ok', totalBytes: fields.SwapTotal, freeBytes: fields.SwapFree }
  return { status: 'ok', totalBytes: fields.MemTotal, availableBytes: fields.MemAvailable, availableRatio: fields.MemAvailable / fields.MemTotal, swap }
}
const unescapeMount = value => value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
/** Parse /proc/self/mountinfo into a path-keyed table (octal escapes decoded). */
export function parseMountinfo(text) {
  const byPath = new Map()
  if (typeof text !== 'string' || text.length === 0) return { status: 'unknown', mounts: [], byPath }
  for (const line of text.split('\n')) {
    const parts = line.trim().split(' ')
    const separator = parts.indexOf('-')
    if (separator < 5 || typeof parts[4] !== 'string' || parts[4].length === 0) continue
    const mountPoint = path.resolve(unescapeMount(parts[4]))
    byPath.set(mountPoint, { mountPoint, fsType: parts[separator + 1] ?? null })
  }
  return byPath.size === 0 ? { status: 'unknown', mounts: [], byPath } : { status: 'ok', mounts: [...byPath.values()], byPath }
}
export function levelForUsage(ratio) {
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) return 'unknown'
  if (ratio >= THRESHOLDS.diskUsed.emergency) return 'emergency'
  if (ratio >= THRESHOLDS.diskUsed.severe) return 'severe'
  return ratio >= THRESHOLDS.diskUsed.warn ? 'warn' : 'ok'
}
export function levelForAvailable(ratio) {
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) return 'unknown'
  if (ratio < THRESHOLDS.memAvailable.emergency) return 'emergency'
  if (ratio < THRESHOLDS.memAvailable.severe) return 'severe'
  return ratio < THRESHOLDS.memAvailable.warn ? 'warn' : 'ok'
}
async function readText(io, target) {
  try { return { status: 'ok', text: await io.readFile(target) } } catch (error) { return { status: 'unknown', reason: `read-${errCode(error)}` } }
}
/** A configured path that is not an actual mount point is never statfs-ed: the
 * kernel would report its parent/root filesystem and look falsely healthy. */
async function sampleMount({ configured, mountTable, io }) {
  const key = path.resolve(configured)
  if (key !== path.resolve('/')) {
    if (mountTable.status !== 'ok') return { path: key, status: 'unknown', reason: 'mount-table-unavailable' }
    if (!mountTable.byPath.has(key)) return { path: key, status: 'not-mounted', reason: 'path-is-not-a-mount' }
  }
  let stats
  try { stats = await io.statfs(key) } catch (error) { return { path: key, status: 'unknown', reason: `statfs-${errCode(error)}` } }
  return diskFields(key, stats, mountTable.byPath?.get(key)?.fsType ?? null)
}
function diskFields(target, stats, fsType) {
  const blocks = Number(stats?.blocks), bfree = Number(stats?.bfree), bavail = Number(stats?.bavail), bsize = Number(stats?.bsize)
  if (![blocks, bfree, bavail, bsize].every(Number.isFinite)
    || blocks <= 0 || bsize <= 0 || bfree < 0 || bavail < 0 || bfree > blocks || bavail > blocks) return { path: target, status: 'unknown', reason: 'inconsistent-statfs' }
  const used = blocks - bfree
  const denominator = used + bavail
  if (denominator <= 0) return { path: target, status: 'unknown', reason: 'inconsistent-statfs' }
  const usedRatio = used / denominator
  const files = Number(stats.files), ffree = Number(stats.ffree)
  const inodes = Number.isFinite(files) && Number.isFinite(ffree) && files > 0 && ffree >= 0 && ffree <= files
    ? { status: 'ok', usedRatio: (files - ffree) / files, level: levelForUsage((files - ffree) / files) }
    : { status: 'unsupported', reason: 'statfs-does-not-report-inodes' }
  return { path: target, status: 'ok', fsType, totalBytes: blocks * bsize, freeBytes: bfree * bsize, availableBytes: bavail * bsize, usedRatio, level: levelForUsage(usedRatio), inodes }
}
async function tasksSummary(tasks) {
  if (typeof tasks !== 'function') return { status: 'unavailable', reason: 'host-not-connected' }
  try {
    const value = await tasks()
    if (value === null || typeof value !== 'object') return { status: 'unavailable', reason: 'host-invalid' }
    const { active, pendingRecovery } = value
    if (!Number.isSafeInteger(active) || active < 0 || !Number.isSafeInteger(pendingRecovery) || pendingRecovery < 0) return { status: 'unavailable', reason: 'host-invalid' }
    return { status: 'ok', active, pendingRecovery }
  } catch { return { status: 'unavailable', reason: 'host-error' } }
}
/** Lightweight read-only check. Non-Linux hosts are unsupported; missing mount
 * tables, mounts or /proc fields stay unknown, never healthy. */
export async function checkResources({ config, io, signal, tasks }) {
  throwIfAborted(signal)
  const platform = io.platform(), sampledAt = io.now(), taskReport = await tasksSummary(tasks)
  let report
  if (platform !== 'linux') {
    report = {
      schemaVersion: 1, status: 'unsupported', platform, sampledAt, reason: 'linux-only',
      mounts: config.mounts.map(item => ({ path: item, status: 'unsupported', reason: 'linux-only' })),
      memory: { status: 'unsupported', reason: 'linux-only' }, swap: { status: 'unsupported', reason: 'linux-only' }, tasks: taskReport,
    }
  } else {
    const memText = await readText(io, '/proc/meminfo')
    const meminfo = memText.status === 'ok' ? parseMeminfo(memText.text) : memText
    const mountText = await readText(io, '/proc/self/mountinfo')
    const mountTable = mountText.status === 'ok' ? parseMountinfo(mountText.text) : { status: 'unknown', mounts: [], byPath: new Map() }
    const mounts = []
    for (const item of config.mounts) {
      throwIfAborted(signal)
      mounts.push(await sampleMount({ configured: item, mountTable, io }))
    }
    const memory = meminfo.status !== 'ok'
      ? { status: meminfo.status ?? 'unknown', reason: meminfo.reason }
      : { status: 'ok', totalBytes: meminfo.totalBytes, availableBytes: meminfo.availableBytes, availableRatio: meminfo.availableRatio, level: levelForAvailable(meminfo.availableRatio) }
    const swap = meminfo.status === 'ok' ? meminfo.swap : { status: meminfo.status ?? 'unknown', reason: meminfo.reason }
    report = { schemaVersion: 1, status: mounts.every(mount => mount.status === 'ok') && memory.status === 'ok' && swap.status !== 'unknown' ? 'ok' : 'degraded', platform, sampledAt, mounts, memory, swap, tasks: taskReport }
  }
  report.decision = decideAdmission(report)
  return report
}
/** Pure admission decision. Severe, emergency or unknown resources never admit
 * a large new task; an emergency admits only necessary tasks. Existing work is
 * never paused or killed. */
export function decideAdmission(report) {
  const reasons = []
  let level = 'ok'
  const bump = (next, reason) => {
    if (RANK[next] > RANK[level]) level = next
    if (reason !== undefined) reasons.push(reason)
  }
  if (report.status === 'unsupported') bump('unknown', { code: 'unsupported', detail: report.reason ?? 'resource sampling unsupported' })
  for (const mount of report.mounts ?? []) {
    if (mount.status !== 'ok') { bump('unknown', { code: 'mount-unknown', detail: `${mount.path}: ${mount.reason ?? mount.status}` }); continue }
    if (mount.level !== 'ok') bump(mount.level, { code: `disk-${mount.level}`, detail: `${mount.path}: ${(mount.usedRatio * 100).toFixed(2)}% used` })
    if (mount.inodes?.status === 'ok' && mount.inodes.level !== 'ok') bump(mount.inodes.level, { code: `inodes-${mount.inodes.level}`, detail: `${mount.path}: ${(mount.inodes.usedRatio * 100).toFixed(2)}% inodes used` })
  }
  const memory = report.memory ?? { status: 'unknown' }
  if (memory.status !== 'ok') bump('unknown', { code: 'memory-unknown', detail: memory.reason ?? 'MemAvailable unavailable' })
  else if (memory.level !== 'ok') bump(memory.level, { code: `memory-${memory.level}`, detail: `MemAvailable ${(memory.availableRatio * 100).toFixed(2)}%` })
  return { level, allowLarge: !['severe', 'emergency', 'unknown'].includes(level), allowNecessary: true, allowNonEssential: level !== 'emergency', reasons }
}
/** Bounded read-only diagnosis. Only level ok skips; non-Linux reports
 * unsupported without touching the filesystem. Warn, severe, emergency and
 * unknown trigger a bounded pass over operator directories and /proc RSS. */
export async function diagnoseResources({ config, io, signal, check }) {
  throwIfAborted(signal)
  const startedAt = io.now()
  const report = await check()
  const level = report.decision.level
  if (report.platform !== 'linux' || report.status === 'unsupported') return { performed: false, reason: 'unsupported', level, startedAt }
  if (level === 'ok') return { performed: false, reason: 'resources-healthy', level, startedAt }
  const deadline = startedAt + config.diagnose.deadlineMs
  const directories = []
  for (const directory of config.diagnose.directories) {
    const stop = stopState(signal, io, deadline)
    if (stop !== null) { directories.push({ path: directory, status: 'skipped', reason: stop }); continue }
    directories.push(await measureDirectory(directory, { io, signal, deadline, limits: config.diagnose }))
  }
  const stop = stopState(signal, io, deadline)
  const processes = stop !== null ? { status: 'skipped', reason: stop, rows: [] } : await sampleProcesses({ io, signal, deadline, limits: config.diagnose })
  return { performed: true, reason: `level-${level}`, level, startedAt, deadline, directories, processes, limits: config.diagnose, cancelled: signal?.aborted === true }
}
function stopState(signal, io, deadline) {
  if (signal?.aborted === true) return 'cancelled'
  return io.now() > deadline ? 'deadline' : null
}
async function measureDirectory(root, { io, signal, deadline, limits }) {
  const resolved = path.resolve(root)
  if (resolved === path.parse(resolved).root) return { path: root, status: 'refused', reason: 'volume-root' }
  const stopAtStart = stopState(signal, io, deadline)
  if (stopAtStart !== null) return { path: root, status: 'skipped', reason: stopAtStart }
  let rootStat
  try { rootStat = await io.lstat(resolved) } catch (error) { return { path: root, status: errCode(error) === 'ENOENT' ? 'missing' : 'unreadable', reason: errCode(error) } }
  if (rootStat.isSymbolicLink()) return { path: root, status: 'refused', reason: 'symlink' }
  if (!rootStat.isDirectory()) return { path: root, status: 'refused', reason: 'not-a-directory' }
  const rootDev = typeof rootStat.dev === 'number' ? rootStat.dev : null
  let apparentBytes = 0, files = 0, scanned = 0, truncated = null
  const stack = [{ dir: resolved, depth: 0 }]
  while (stack.length > 0) {
    const stop = stopState(signal, io, deadline)
    if (stop !== null) { truncated = stop; break }
    const current = stack.pop()
    let dir
    try { dir = await io.readdir(current.dir) } catch (error) { truncated ??= `unreadable-${errCode(error)}`; continue }
    for await (const dirent of dir) {
      const stopInside = stopState(signal, io, deadline)
      if (stopInside !== null) { truncated = stopInside; break }
      if (scanned >= limits.maxEntries) { truncated = 'entry-cap'; break }
      scanned += 1
      if (dirent.isSymbolicLink()) continue
      const full = path.join(current.dir, dirent.name)
      let stat
      try { stat = await io.lstat(full) } catch { truncated ??= 'unreadable-entry'; continue }
      if (stat.isSymbolicLink()) continue
      if (rootDev !== null && typeof stat.dev === 'number' && stat.dev !== rootDev) { truncated ??= 'cross-device'; continue }
      if (dirent.isDirectory()) {
        if (current.depth < limits.maxDepth) stack.push({ dir: full, depth: current.depth + 1 })
        else truncated ??= 'depth-cap'
        continue
      }
      if (!dirent.isFile()) continue
      apparentBytes += stat.size
      files += 1
    }
    if (truncated === 'entry-cap' || truncated === 'cancelled' || truncated === 'deadline') break
  }
  return { path: root, status: 'ok', apparentBytes, files, scanned, truncated }
}
/** Rank processes by VmRSS from /proc/<pid>/status. Only the VmRSS line is
 * parsed; argv, environ, cmdline, comm and process names are never exposed or
 * read. Missing /proc degrades to unavailable. */
async function sampleProcesses({ io, signal, deadline, limits }) {
  const stopAtStart = stopState(signal, io, deadline)
  if (stopAtStart !== null) return { status: 'skipped', reason: stopAtStart, rows: [] }
  let entries
  try { entries = await io.readdir('/proc') } catch (error) { return { status: 'unavailable', reason: `proc-${errCode(error)}`, rows: [] } }
  const rows = []
  let scanned = 0
  for await (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name
    if (typeof name !== 'string' || !/^\d+$/.test(name)) continue
    if (scanned >= limits.processScanCap) return { status: 'ok', truncated: 'process-cap', rows: rankProcesses(rows, limits.processLimit), scanned }
    const stop = stopState(signal, io, deadline)
    if (stop !== null) return { status: stop, rows: rankProcesses(rows, limits.processLimit), scanned }
    scanned += 1
    try {
      const status = await io.readFile(`/proc/${name}/status`)
      const match = /^VmRSS:\s+(\d+)\s+kB\s*$/m.exec(String(status))
      if (match !== null) rows.push({ pid: Number(name), rssBytes: Number(match[1]) * 1024 })
    } catch {
      // Process exited or became unreadable between readdir and read; keep going.
    }
  }
  return { status: 'ok', rows: rankProcesses(rows, limits.processLimit), scanned }
}
const rankProcesses = (rows, limit) => rows.slice().sort((left, right) => right.rssBytes - left.rssBytes).slice(0, limit)
const pathKey = target => process.platform === 'win32' ? target.toLowerCase() : target
const samePath = (left, right) => pathKey(left) === pathKey(right)
function isWithin(parent, candidate) {
  const rel = path.relative(parent, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}
const overlaps = (left, right) => samePath(left, right) || isWithin(left, right) || isWithin(right, left)
function prefixes(root, candidate) {
  const parts = path.relative(root, candidate).split(path.sep).filter(Boolean)
  const out = []
  let current = root
  for (const part of parts) { current = path.join(current, part); out.push(current) }
  return out
}
function longestRoot(roots, candidate) {
  let best
  for (const root of roots) if (isWithin(root, candidate) && (best === undefined || root.length > best.length)) best = root
  return best
}
/** PREVIEW ONLY. Candidates come from a trusted host ledger; tool arguments
 * cannot supply paths or PIDs. Explicit clearance evidence is required; active,
 * pending-recovery, unknown, retained, shared, protected, symlinked, duplicate
 * or cross-root entries are never candidates. */
export async function cleanupResources({ config, io, leases, signal }) {
  throwIfAborted(signal)
  const empty = { candidates: [], skipped: [] }
  if (typeof leases !== 'function') return { status: 'ledger-not-connected', reason: 'no-trusted-host-ledger', ...empty }
  if (config.cleanup.scratchRoots.length === 0) return { status: 'unconfirmable', reason: 'no-scratch-roots-configured', ...empty }
  let entries
  try { entries = await leases() } catch (error) { return { status: 'unconfirmable', reason: `ledger-${errCode(error)}`, ...empty } }
  if (!Array.isArray(entries)) return { status: 'unconfirmable', reason: 'ledger-invalid', ...empty }
  if (entries.length > config.cleanup.maxEntries) {
    return { status: 'unconfirmable', reason: 'ledger-exceeds-preview-window', seen: entries.length, maxEntries: config.cleanup.maxEntries, ...empty }
  }
  const pathCounts = new Map()
  const { scratchRoots } = config.cleanup
  for (const entry of entries) {
    if (!isAbs(entry?.scratchPath)) continue
    const key = pathKey(path.resolve(entry.scratchPath))
    if (scratchRoots.some(root => samePath(root, key)) || longestRoot(scratchRoots, key) === undefined) continue
    pathCounts.set(key, (pathCounts.get(key) ?? 0) + 1)
  }
  const paths = [...pathCounts.keys()]
  const conflicts = new Map()
  for (const target of paths) {
    if (pathCounts.get(target) > 1) conflicts.set(target, 'duplicate-path')
    else if (paths.some(other => other !== target && overlaps(other, target))) conflicts.set(target, 'overlapping-path')
  }
  const candidates = [], skipped = []
  for (const entry of entries) {
    throwIfAborted(signal)
    const result = await classifyEntry(entry, config, io, conflicts, signal)
    if (result.candidate !== undefined) candidates.push(result.candidate)
    else skipped.push(result.skipped)
  }
  const truncated = candidates.length > config.cleanup.maxCandidates ? 'candidate-cap' : null
  return { status: 'preview', candidates: candidates.slice(0, config.cleanup.maxCandidates), skipped, truncated, note: 'preview only: no file is deleted, stopped, paused or rescheduled; sizeBytes comes from the ledger only' }
}
const trustedSize = value => (Number.isSafeInteger(value) && value >= 0 ? value : null)
async function classifyEntry(entry, config, io, conflicts, signal) {
  const skip = (reason, detail) => ({ skipped: { id: typeof entry?.id === 'string' ? entry.id : null, reason, detail } })
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return skip('unknown-identity', 'entry is not an object')
  if (typeof entry.id !== 'string' || entry.id.length === 0) return skip('unknown-identity', 'entry has no id')
  if (entry.active === true) return skip('active-lease', 'entry reports an active lease')
  if (entry.active !== false) return skip('active-not-false', `active=${JSON.stringify(entry.active)}`)
  if (entry.state !== 'settled') return skip(entry.state === 'pending-recovery' ? 'pending-recovery' : 'not-settled', `state=${String(entry.state)}`)
  if (entry.recovery !== 'none') {
    if (entry.recovery === undefined || entry.recovery === null) return skip('missing-recovery-evidence', 'recovery must be explicitly none')
    return skip('pending-recovery', `recovery=${String(entry.recovery)}`)
  }
  if (entry.retained === true) return skip('retained', 'entry is marked retained')
  if (entry.retained !== false) return skip('retained-not-false', `retained=${JSON.stringify(entry.retained)}`)
  if (entry.shared === true) return skip('shared', 'entry is marked shared')
  if (entry.shared !== false) return skip('shared-not-false', `shared=${JSON.stringify(entry.shared)}`)
  if (!isAbs(entry.scratchPath)) return skip('invalid-path', 'scratchPath is not absolute')
  const scratchPath = path.resolve(entry.scratchPath)
  const conflict = conflicts.get(pathKey(scratchPath))
  if (conflict !== undefined) return skip(conflict, 'another ledger record binds an overlapping scratch path')
  if (config.cleanup.scratchRoots.some(root => samePath(root, scratchPath))) return skip('root-itself', scratchPath)
  const root = longestRoot(config.cleanup.scratchRoots, scratchPath)
  if (root === undefined) return skip('outside-scratch-root', scratchPath)
  if (entry.root !== undefined && (!isAbs(entry.root) || !samePath(path.resolve(entry.root), root))) return skip('foreign-root', String(entry.root))
  if (config.cleanup.protectedRoots.some(item => overlaps(item, scratchPath))) return skip('protected-path', scratchPath)
  let rootReal, candidateReal
  try { rootReal = await io.realpath(root) } catch (error) { return skip(errCode(error) === 'ENOENT' ? 'absent' : 'unreadable', `${root}: ${errCode(error)}`) }
  if (!samePath(rootReal, root)) return skip('symlink', root)
  throwIfAborted(signal)
  try { candidateReal = await io.realpath(scratchPath) } catch (error) { return skip(errCode(error) === 'ENOENT' ? 'absent' : 'unreadable', `${scratchPath}: ${errCode(error)}`) }
  if (!samePath(candidateReal, scratchPath)) return skip('symlink', scratchPath)
  if (!isWithin(rootReal, candidateReal)) return skip('outside-scratch-root', candidateReal)
  const chain = [root, ...prefixes(root, scratchPath)]
  if (chain.length > 64) return skip('too-deep', `${chain.length} path segments`)
  for (let index = 0; index < chain.length; index += 1) {
    throwIfAborted(signal)
    const current = chain[index]
    let stat
    try { stat = await io.lstat(current) } catch (error) { return skip(errCode(error) === 'ENOENT' ? 'absent' : 'unreadable', `${current}: ${errCode(error)}`) }
    if (stat.isSymbolicLink()) return skip('symlink', current)
    if (index === chain.length - 1 && !stat.isDirectory()) return skip('not-a-directory', current)
  }
  throwIfAborted(signal)
  return { candidate: { id: entry.id, path: scratchPath, reason: 'settled-private-scratch', sizeBytes: trustedSize(entry.sizeBytes) } }
}
export const systemIo = Object.freeze({
  platform: () => process.platform,
  now: () => Date.now(),
  readFile: target => fsp.readFile(target, 'utf8'),
  readdir: target => fsp.opendir(target),
  lstat: target => fsp.lstat(target),
  realpath: target => fsp.realpath(target),
  statfs: target => fsp.statfs(target),
})
/** Build the three handlers. `leases` and `tasks` are trusted host callbacks;
 * omitted, their outputs stay explicitly unavailable. */
export function createGuardian(options = {}) {
  const config = normalizeConfig(options.config ?? {})
  const io = options.io ?? systemIo
  const check = signal => checkResources({ config, io, signal, tasks: options.tasks })
  return {
    config,
    check,
    diagnose: signal => diagnoseResources({ config, io, signal, check: () => check(signal) }),
    cleanup: signal => cleanupResources({ config, io, leases: options.leases, signal }),
  }
}
