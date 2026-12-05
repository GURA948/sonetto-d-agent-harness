import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  checkResources, cleanupResources, createGuardian, levelForAvailable, levelForUsage,
  normalizeConfig, parseMeminfo, parseMountinfo,
} from '../guardian.mjs'

const R = target => path.resolve(target)
const MEM_OK = 'MemTotal: 1000000 kB\nMemAvailable: 500000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n'
const MEM_EMERGENCY = 'MemTotal: 1000000 kB\nMemAvailable: 40000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n'
const mountLine = (mountPoint, fsType = 'ext4') => `36 25 8:1 / ${mountPoint.replaceAll(' ', '\\040')} rw - ${fsType} sda1 rw`
const mountinfo = (...points) => `${points.map(point => mountLine(point)).join('\n')}\n`
const statfsOf = ({ blocks = 1000, bfree = 500, bavail = 400, files = 0, ffree = 0, bsize = 4096 } = {}) => ({ blocks, bfree, bavail, files, ffree, bsize })
const dirent = (name, kind) => ({ name, isFile: () => kind === 'file', isDirectory: () => kind === 'dir', isSymbolicLink: () => kind === 'symlink' })
const lstatOf = (kind, dev = 7) => ({ dev, size: 0, isFile: () => kind === 'file', isDirectory: () => kind === 'dir', isSymbolicLink: () => kind === 'symlink' })
const statusOf = kb => `Name:\tproc\nVmRSS:\t ${kb} kB\nThreads:\t1\n`
const evidence = overrides => ({ state: 'settled', active: false, recovery: 'none', retained: false, shared: false, ...overrides })

function countingDir(entries, state) {
  return {
    [Symbol.asyncIterator]: () => {
      let index = 0
      return {
        async next() {
          if (index >= entries.length) return { done: true, value: undefined }
          state.pulled += 1
          return { done: false, value: entries[index++] }
        },
        async return() { return { done: true } },
      }
    },
  }
}

function fakeIo(options = {}) {
  const calls = { readFile: [], readdir: [], lstat: [], realpath: [], statfs: [] }
  const files = options.files ?? {}, dirents = options.dirents ?? {}, lstats = options.lstats ?? {}, stats = options.stats ?? {}
  const realpaths = options.realpaths ?? {}
  const missing = target => Object.assign(new Error(`ENOENT ${target}`), { code: 'ENOENT' })
  return {
    calls,
    platform: () => options.platform ?? 'linux',
    now: options.now ?? (() => 10_000),
    async readFile(target) { calls.readFile.push(target); if (target in files) return files[target]; throw missing(target) },
    async readdir(target) { calls.readdir.push(target); if (target in dirents) return dirents[target]; throw missing(target) },
    async lstat(target) { calls.lstat.push(target); if (target in lstats) return lstats[target]; throw missing(target) },
    async realpath(target) { calls.realpath.push(target); if (target in realpaths) return realpaths[target]; return target },
    async statfs(target) { calls.statfs.push(target); if (target in stats) return stats[target]; throw Object.assign(new Error(`EACCES ${target}`), { code: 'EACCES' }) },
  }
}

const healthyIo = () => fakeIo({ files: { '/proc/meminfo': MEM_OK, '/proc/self/mountinfo': mountinfo('/') }, stats: { [R('/')]: statfsOf() } })

async function withTempDir(run) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'rg-'))
  try { return await run(tmp) } finally { await fsp.rm(tmp, { recursive: true, force: true }) }
}

async function snapshotTree(root) {
  const rows = []
  async function walk(dir) {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) {
        const stat = await fsp.stat(full)
        rows.push(`${path.relative(root, full)}|${stat.size}|${stat.mtimeMs}|${await fsp.readFile(full, 'utf8')}`)
      }
    }
  }
  await walk(root)
  return rows.sort()
}

test('meminfo, mountinfo and thresholds stay raw and unrounded', () => {
  const info = parseMeminfo('MemTotal: 1000000 kB\nMemAvailable: 200000 kB\nSwapTotal: 100000 kB\nSwapFree: 40000 kB\n')
  assert.equal(info.status, 'ok')
  assert.equal(info.totalBytes, 1000000 * 1024)
  assert.equal(info.availableRatio, 0.2)
  assert.deepEqual(info.swap, { status: 'ok', totalBytes: 100000 * 1024, freeBytes: 40000 * 1024 })
  assert.equal(levelForAvailable(0.2), 'ok')
  assert.equal(levelForAvailable(0.1999), 'warn')
  assert.equal(levelForAvailable(0.1), 'warn')
  assert.equal(levelForAvailable(0.0999), 'severe')
  assert.equal(levelForAvailable(0.05), 'severe')
  assert.equal(levelForAvailable(0.0499), 'emergency')
  assert.equal(levelForUsage(0.8), 'warn')
  assert.equal(levelForUsage(0.7999), 'ok')
  assert.equal(levelForUsage(0.9), 'severe')
  assert.equal(levelForUsage(0.95), 'emergency')
  assert.equal(levelForUsage(Number.NaN), 'unknown')
  assert.deepEqual(parseMeminfo(''), { status: 'unknown', reason: 'empty' })
  assert.equal(parseMeminfo('garbage').reason, 'missing-memory-fields')
  assert.equal(parseMeminfo('MemTotal: 100 kB\nMemAvailable: 200 kB').reason, 'inconsistent-memory-fields')
  assert.deepEqual(parseMeminfo('MemTotal: 100 kB\nMemAvailable: 50 kB\n').swap, { status: 'unknown', reason: 'missing-swap-fields' })
  assert.deepEqual(parseMeminfo('MemTotal: 100 kB\nMemAvailable: 50 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n').swap, { status: 'absent', totalBytes: 0, freeBytes: 0 })
  assert.equal(parseMountinfo('').status, 'unknown')
  assert.equal(parseMountinfo(mountinfo('/data disk')).byPath.get(R('/data disk')).fsType, 'ext4')
})

test('unsupported platforms, missing mounts and missing mount tables never look healthy', async () => {
  let io = fakeIo({ platform: 'win32' })
  let report = await checkResources({ config: normalizeConfig({ mounts: ['/data'] }), io })
  assert.equal(report.status, 'unsupported')
  assert.equal(report.mounts[0].status, 'unsupported')
  assert.equal(report.decision.level, 'unknown')
  assert.equal(report.decision.allowLarge, false)
  assert.equal(report.decision.allowNecessary, true)
  assert.equal(report.decision.allowNonEssential, true)
  assert.equal(io.calls.readFile.length + io.calls.statfs.length, 0)
  io = fakeIo({ files: { '/proc/meminfo': MEM_OK, '/proc/self/mountinfo': mountinfo('/') }, stats: { [R('/')]: statfsOf() } })
  report = await checkResources({ config: normalizeConfig({ mounts: ['/data'] }), io })
  assert.equal(report.mounts[0].status, 'not-mounted')
  assert.equal(report.mounts[0].reason, 'path-is-not-a-mount')
  assert.equal(io.calls.statfs.length, 0)
  assert.equal(report.status, 'degraded')
  assert.equal(report.decision.level, 'unknown')
  assert.ok(report.decision.reasons.some(reason => reason.code === 'mount-unknown'))
  io = fakeIo({ files: { '/proc/meminfo': MEM_OK } })
  report = await checkResources({ config: normalizeConfig({ mounts: ['/data'] }), io })
  assert.equal(report.mounts[0].reason, 'mount-table-unavailable')
  assert.equal(io.calls.statfs.length, 0)
})

test('healthy sample keeps data raw and only reports trusted task counts', async () => {
  const io = fakeIo({
    files: { '/proc/meminfo': MEM_OK, '/proc/self/mountinfo': mountinfo('/', '/data') },
    stats: { [R('/')]: statfsOf(), [R('/data')]: statfsOf({ files: 100, ffree: 50 }) },
  })
  const config = normalizeConfig({ mounts: ['/', '/data'] })
  let report = await checkResources({ config, io, tasks: async () => ({ active: 2, pendingRecovery: 1 }) })
  assert.equal(report.status, 'ok')
  assert.equal(report.mounts.length, 2)
  assert.equal(report.mounts[1].inodes.usedRatio, 0.5)
  assert.equal(report.mounts[0].fsType, 'ext4')
  assert.equal(report.memory.status, 'ok')
  assert.equal(report.swap.status, 'absent')
  assert.deepEqual(report.tasks, { status: 'ok', active: 2, pendingRecovery: 1 })
  assert.equal(report.decision.level, 'ok')
  assert.equal(report.decision.allowLarge, true)
  assert.equal(report.decision.allowNonEssential, true)
  report = await checkResources({ config, io: healthyIo() })
  assert.deepEqual(report.tasks, { status: 'unavailable', reason: 'host-not-connected' })
  assert.equal('active' in report.tasks, false)
  report = await checkResources({ config, io: healthyIo(), tasks: async () => ({ active: 0 }) })
  assert.deepEqual(report.tasks, { status: 'unavailable', reason: 'host-invalid' })
  report = await checkResources({ config, io: healthyIo(), tasks: () => { throw new Error('boom') } })
  assert.deepEqual(report.tasks, { status: 'unavailable', reason: 'host-error' })
})

test('admission has independent size and class gates across severe, unknown and emergency', async () => {
  const config = normalizeConfig({})
  let report = await checkResources({
    config,
    io: fakeIo({
      files: { '/proc/meminfo': MEM_OK, '/proc/self/mountinfo': mountinfo('/') },
      stats: { [R('/')]: statfsOf({ blocks: 1000, bfree: 80, bavail: 80 }) },
    }),
  })
  assert.equal(report.decision.level, 'severe')
  assert.equal(report.decision.allowLarge, false)
  assert.equal(report.decision.allowNecessary, true)
  assert.equal(report.decision.allowNonEssential, true)
  report = await checkResources({ config, io: fakeIo({ files: { '/proc/meminfo': 'garbage', '/proc/self/mountinfo': mountinfo('/') }, stats: { [R('/')]: statfsOf() } }) })
  assert.equal(report.decision.level, 'unknown')
  assert.equal(report.decision.allowLarge, false)
  assert.equal(report.decision.allowNecessary, true)
  assert.equal(report.decision.allowNonEssential, true)
  report = await checkResources({
    config,
    io: fakeIo({
      files: { '/proc/meminfo': MEM_EMERGENCY, '/proc/self/mountinfo': mountinfo('/') },
      stats: { [R('/')]: statfsOf({ blocks: 1000, bfree: 40, bavail: 20 }) },
    }),
  })
  assert.equal(report.decision.level, 'emergency')
  assert.equal(report.decision.allowLarge, false)
  assert.equal(report.decision.allowNecessary, true)
  assert.equal(report.decision.allowNonEssential, false)
  assert.ok(report.decision.reasons.some(reason => reason.code === 'disk-emergency'))
  assert.ok(report.decision.reasons.some(reason => reason.code === 'memory-emergency'))
})

test('diagnosis skips only ok, diagnoses warn, and never scans on non-Linux', async () => {
  const healthy = healthyIo()
  let result = await createGuardian({ config: {}, io: healthy }).diagnose()
  assert.equal(result.performed, false)
  assert.equal(result.reason, 'resources-healthy')
  assert.equal(healthy.calls.readdir.length, 0)
  const windows = fakeIo({ platform: 'win32' })
  result = await createGuardian({ config: {}, io: windows }).diagnose()
  assert.equal(result.performed, false)
  assert.equal(result.reason, 'unsupported')
  assert.equal(windows.calls.readFile.length + windows.calls.readdir.length + windows.calls.lstat.length, 0)
  const warn = fakeIo({
    files: { '/proc/meminfo': MEM_OK, '/proc/self/mountinfo': mountinfo('/'), '/proc/1/status': statusOf(2048) },
    dirents: { '/proc': ['1'] },
    stats: { [R('/')]: statfsOf({ blocks: 1000, bfree: 199, bavail: 199 }) },
  })
  result = await createGuardian({ config: {}, io: warn }).diagnose()
  assert.equal(result.performed, true)
  assert.equal(result.level, 'warn')
  assert.deepEqual(result.processes.rows, [{ pid: 1, rssBytes: 2048 * 1024 }])
  assert.ok(warn.calls.readFile.includes('/proc/1/status'))
  assert.ok(warn.calls.readFile.every(target => !target.endsWith('/statm')))
})

test('anomaly diagnosis walks only configured directories and ranks VmRSS without argv', { timeout: 10_000 }, async () => {
  await withTempDir(async tmp => {
    const dir = path.join(tmp, 'logs')
    await fsp.mkdir(path.join(dir, 'sub'), { recursive: true })
    await fsp.writeFile(path.join(dir, 'a.log'), Buffer.alloc(100, 1))
    await fsp.writeFile(path.join(dir, 'sub', 'b.log'), Buffer.alloc(50, 2))
    const readPaths = []
    const procFiles = {
      '/proc/meminfo': MEM_EMERGENCY, '/proc/self/mountinfo': mountinfo('/'),
      '/proc/1/status': statusOf(40), '/proc/2/status': statusOf(90),
    }
    const io = {
      platform: () => 'linux',
      now: () => Date.now(),
      async readFile(target) {
        readPaths.push(target)
        if (Object.hasOwn(procFiles, target)) return procFiles[target]
        if (target.startsWith('/proc/')) throw Object.assign(new Error('fixture process disappeared'), { code: 'ENOENT' })
        return fsp.readFile(target, 'utf8')
      },
      async readdir(target) { if (target === '/proc') return ['1', '2', 'self', '3']; return fsp.opendir(target) },
      async lstat(target) { return fsp.lstat(target) },
      async realpath(target) { return fsp.realpath(target) },
      async statfs(target) { if (target === R('/')) return statfsOf(); throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) },
    }
    const result = await createGuardian({
      config: { diagnose: { directories: [dir], maxDepth: 2, maxEntries: 100, processLimit: 5 } }, io,
    }).diagnose()
    assert.equal(result.performed, true)
    assert.equal(result.level, 'emergency')
    assert.equal(result.cancelled, false)
    assert.deepEqual(result.directories[0], { path: dir, status: 'ok', apparentBytes: 150, files: 2, scanned: 3, truncated: null })
    assert.deepEqual(result.processes.rows, [{ pid: 2, rssBytes: 90 * 1024 }, { pid: 1, rssBytes: 40 * 1024 }])
    assert.ok(readPaths.every(target => !target.includes('cmdline') && !target.includes('environ') && !target.endsWith('/comm') && !target.endsWith('/statm')))
    assert.deepEqual(readPaths.filter(target => target.startsWith('/proc/')).sort(),
      ['/proc/1/status', '/proc/2/status', '/proc/3/status', '/proc/meminfo', '/proc/self/mountinfo'])
  })
})

test('diagnosis honours lazy iteration, caps, device, deadline, volume root and cancellation', { timeout: 10_000 }, async () => {
  await withTempDir(async tmp => {
    const dir = path.join(tmp, 'logs')
    const sub = path.join(dir, 'sub')
    await fsp.mkdir(sub, { recursive: true })
    await fsp.writeFile(path.join(dir, 'a.log'), Buffer.alloc(100, 1))
    await fsp.writeFile(path.join(sub, 'b.log'), Buffer.alloc(50, 2))
    const baseFiles = { '/proc/meminfo': MEM_EMERGENCY, '/proc/self/mountinfo': mountinfo('/') }
    const mkIo = overrides => ({
      platform: () => 'linux',
      now: () => Date.now(),
      async readFile(target) { if (target in baseFiles) return baseFiles[target]; return fsp.readFile(target, 'utf8') },
      async readdir(target) { if (target === '/proc') return ['1']; return fsp.opendir(target) },
      async lstat(target) { return fsp.lstat(target) },
      async realpath(target) { return fsp.realpath(target) },
      async statfs(target) { if (target === R('/')) return statfsOf(); throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) },
      ...overrides,
    })
    let result = await createGuardian({ config: { diagnose: { directories: [dir], maxDepth: 0 } }, io: mkIo() }).diagnose()
    assert.equal(result.directories[0].apparentBytes, 100)
    assert.equal(result.directories[0].truncated, 'depth-cap')
    const pulled = { pulled: 0 }
    const root = R('/rg-fake')
    const lazy = fakeIo({
      files: baseFiles, stats: { [R('/')]: statfsOf() },
      dirents: { '/proc': ['1'], [root]: countingDir([dirent('sub', 'dir'), dirent('a.log', 'file')], pulled) },
      lstats: { [root]: lstatOf('dir'), [path.join(root, 'sub')]: lstatOf('dir'), [path.join(root, 'a.log')]: { ...lstatOf('file'), size: 10 } },
    })
    result = await createGuardian({ config: { diagnose: { directories: [root], maxDepth: 0, maxEntries: 1 } }, io: lazy }).diagnose()
    assert.equal(pulled.pulled, 2)
    assert.equal(result.directories[0].scanned, 1)
    assert.equal(result.directories[0].truncated, 'entry-cap')
    const cross = mkIo({
      async lstat(target) {
        const stat = await fsp.lstat(target)
        if (target !== sub) return stat
        return { dev: stat.dev + 1, size: stat.size, isFile: () => stat.isFile(), isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink() }
      },
    })
    result = await createGuardian({ config: { diagnose: { directories: [dir], maxDepth: 2 } }, io: cross }).diagnose()
    assert.equal(result.directories[0].apparentBytes, 100)
    assert.equal(result.directories[0].truncated, 'cross-device')
    result = await createGuardian({ config: { diagnose: { directories: [R('/')] } }, io: mkIo() }).diagnose()
    assert.equal(result.directories[0].status, 'refused')
    assert.equal(result.directories[0].reason, 'volume-root')
    let calls = 0
    const jumpy = mkIo({ now: () => (calls++ < 2 ? 0 : 1_000_000) })
    result = await createGuardian({ config: { diagnose: { directories: [dir, sub], deadlineMs: 50 } }, io: jumpy }).diagnose()
    assert.equal(result.directories[0].status, 'skipped')
    assert.equal(result.directories[0].reason, 'deadline')
    assert.equal(result.directories[1].status, 'skipped')
    assert.equal(result.processes.status, 'skipped')
    assert.equal(result.processes.reason, 'deadline')
    const controller = new AbortController()
    const cancelling = mkIo({
      async readdir(target) {
        if (target === '/proc') return ['1']
        if (target === dir) controller.abort()
        return fsp.opendir(target)
      },
    })
    result = await createGuardian({ config: { diagnose: { directories: [dir] } }, io: cancelling }).diagnose(controller.signal)
    assert.equal(result.directories[0].truncated, 'cancelled')
    assert.equal(result.processes.status, 'skipped')
    assert.equal(result.processes.reason, 'cancelled')
    assert.equal(result.cancelled, true)
    await assert.rejects(
      () => createGuardian({ config: { diagnose: { directories: [dir] } }, io: mkIo() }).diagnose(AbortSignal.abort()),
      error => error.name === 'AbortError',
    )
  })
})

test('cleanup without a trusted ledger or with an oversized ledger fails closed', async () => {
  const io = fakeIo()
  let result = await cleanupResources({ config: normalizeConfig({ cleanup: { scratchRoots: [R('/scratch')] } }), io })
  assert.equal(result.status, 'ledger-not-connected')
  assert.equal(result.reason, 'no-trusted-host-ledger')
  assert.deepEqual(result.candidates, [])
  assert.equal(io.calls.lstat.length, 0)
  result = await cleanupResources({ config: normalizeConfig({}), io, leases: async () => [] })
  assert.equal(result.status, 'unconfirmable')
  assert.equal(result.reason, 'no-scratch-roots-configured')
  result = await cleanupResources({
    config: normalizeConfig({ cleanup: { scratchRoots: [R('/scratch')], maxEntries: 2 } }), io,
    leases: async () => [evidence({ id: 'a' }), evidence({ id: 'b' }), evidence({ id: 'c' })],
  })
  assert.equal(result.status, 'unconfirmable')
  assert.equal(result.reason, 'ledger-exceeds-preview-window')
  assert.equal(result.seen, 3)
  assert.equal(result.maxEntries, 2)
  assert.deepEqual(result.candidates, [])
  result = await cleanupResources({
    config: normalizeConfig({ cleanup: { scratchRoots: [R('/scratch')] } }), io,
    leases: async () => { throw new Error('ledger down') },
  })
  assert.equal(result.status, 'unconfirmable')
  assert.ok(result.reason.startsWith('ledger-'))
})

test('preview requires explicit clearance evidence, positive reasons and trusted sizes', { timeout: 10_000 }, async () => {
  await withTempDir(async tmp => {
    const scratch = path.join(tmp, 'scratch')
    const job = path.join(scratch, 'job-1')
    const keep = path.join(scratch, 'keep')
    const job2 = path.join(scratch, 'job-3')
    await fsp.mkdir(job, { recursive: true })
    await fsp.mkdir(keep, { recursive: true })
    await fsp.mkdir(job2, { recursive: true })
    await fsp.writeFile(path.join(job, 'payload.txt'), 'payload')
    await fsp.writeFile(path.join(job2, 'payload.txt'), 'payload-2')
    await fsp.writeFile(path.join(scratch, 'notes.txt'), 'note')
    await fsp.writeFile(path.join(keep, 'main.mjs'), 'code')
    const before = await snapshotTree(tmp)
    const entries = [
      evidence({ id: 'ok-1', scratchPath: job, root: scratch, sizeBytes: 4096 }),
      evidence({ id: 'ok-2', scratchPath: job2, root: scratch }),
      evidence({ id: 'active', active: true, scratchPath: path.join(scratch, 'a') }),
      evidence({ id: 'pending', state: 'pending-recovery', scratchPath: path.join(scratch, 'b') }),
      evidence({ id: 'recovery', recovery: 'pending', scratchPath: path.join(scratch, 'c') }),
      evidence({ id: 'retained', retained: true, scratchPath: path.join(scratch, 'd') }),
      evidence({ id: 'shared', shared: true, scratchPath: path.join(scratch, 'e') }),
      evidence({ id: 'protected', scratchPath: keep }),
      evidence({ id: 'contains-protected', scratchPath: path.join(scratch, 'job-2') }),
      evidence({ id: 'outside', scratchPath: path.join(tmp, 'other') }),
      evidence({ id: 'foreign', scratchPath: path.join(scratch, 'job-foreign'), root: path.join(tmp, 'other-root') }),
      evidence({ id: 'missing', scratchPath: path.join(scratch, 'gone') }),
      evidence({ id: 'notdir', scratchPath: path.join(scratch, 'notes.txt') }),
      evidence({ id: 'rootitself', scratchPath: scratch }),
      evidence({ id: 'dotdot', scratchPath: path.join(scratch, '..', 'escape') }),
      evidence({ id: 'sibling', scratchPath: path.join(`${scratch}-evil`, 'job') }),
      { id: 'no-active', state: 'settled', recovery: 'none', retained: false, shared: false, scratchPath: path.join(scratch, 'no-active') },
      evidence({ id: 'active-number', active: 1, scratchPath: path.join(scratch, 'strict-1') }),
      evidence({ id: 'retained-string', retained: 'false', scratchPath: path.join(scratch, 'strict-2') }),
      evidence({ id: 'shared-null', shared: null, scratchPath: path.join(scratch, 'strict-3') }),
      { id: 'no-recovery', state: 'settled', active: false, retained: false, shared: false, scratchPath: path.join(scratch, 'no-recovery') },
      evidence({ id: 'dup-a', scratchPath: path.join(scratch, 'dup') }),
      evidence({ id: 'dup-b', scratchPath: path.join(scratch, 'dup') }),
    ]
    entries.splice(10, 0, { state: 'settled', active: false, recovery: 'none', retained: false, shared: false, scratchPath: path.join(scratch, 'no-id') })
    const result = await createGuardian({
      config: { cleanup: { scratchRoots: [scratch], protectedRoots: [keep, path.join(scratch, 'job-2', 'inner')] } },
      leases: async () => entries,
    }).cleanup()
    assert.equal(result.status, 'preview')
    assert.deepEqual(result.candidates, [
      { id: 'ok-1', path: job, reason: 'settled-private-scratch', sizeBytes: 4096 },
      { id: 'ok-2', path: job2, reason: 'settled-private-scratch', sizeBytes: null },
    ])
    const reasons = {}
    for (const item of result.skipped) reasons[item.id ?? 'null'] = item.reason
    const expected = {
      active: 'active-lease', pending: 'pending-recovery', recovery: 'pending-recovery', retained: 'retained',
      shared: 'shared', protected: 'protected-path', 'contains-protected': 'protected-path',
      outside: 'outside-scratch-root', foreign: 'foreign-root', missing: 'absent',
      notdir: 'not-a-directory', rootitself: 'root-itself', dotdot: 'outside-scratch-root',
      sibling: 'outside-scratch-root', 'no-active': 'active-not-false', 'active-number': 'active-not-false',
      'retained-string': 'retained-not-false', 'shared-null': 'shared-not-false', 'no-recovery': 'missing-recovery-evidence',
      'dup-a': 'duplicate-path', 'dup-b': 'duplicate-path',
    }
    for (const [id, reason] of Object.entries(expected)) assert.equal(reasons[id], reason, id)
    assert.equal(reasons.null, 'unknown-identity')
    assert.equal(result.truncated, null)
    assert.match(result.note, /preview only/)
    assert.deepEqual(await snapshotTree(tmp), before)
  })
})

test('preview refuses nested leases and Windows path aliases', { timeout: 10_000 }, async () => {
  await withTempDir(async scratch => {
    const parent = path.join(scratch, 'Finished')
    const child = path.join(parent, 'Active')
    await fsp.mkdir(child, { recursive: true })
    const payload = path.join(child, 'payload.txt')
    await fsp.writeFile(payload, 'active')
    const finished = evidence({ id: 'finished', scratchPath: parent })
    const preview = (entries, protectedRoots = []) => createGuardian({
      config: { cleanup: { scratchRoots: [scratch], protectedRoots } },
      leases: async () => entries,
    }).cleanup()
    const nested = await preview([finished, evidence({ id: 'active', active: true, scratchPath: child })])
    assert.deepEqual(nested.candidates, [])
    assert.deepEqual(nested.skipped.map(entry => entry.reason), ['overlapping-path', 'active-lease'])
    if (process.platform === 'win32') {
      const alias = path.join(scratch, 'finished')
      assert.equal((await preview([finished, evidence({ id: 'other', scratchPath: alias })])).skipped[0].reason, 'duplicate-path')
      assert.equal((await preview([finished], [alias])).skipped[0].reason, 'protected-path')
    }
    assert.equal(await fsp.readFile(payload, 'utf8'), 'active')
  })
})

test('symlinked parents, components and scratch roots are never cleanable', async () => {
  const scratch = R('/rg-scratch')
  const job = path.join(scratch, 'job')
  const config = normalizeConfig({ cleanup: { scratchRoots: [scratch] } })
  let io = fakeIo({ lstats: { [scratch]: lstatOf('dir'), [job]: lstatOf('symlink') } })
  let result = await cleanupResources({ config, io, leases: async () => [evidence({ id: 'link', scratchPath: job })] })
  assert.equal(result.candidates.length, 0)
  assert.equal(result.skipped[0].reason, 'symlink')
  io = fakeIo({ lstats: { [scratch]: lstatOf('symlink') } })
  result = await cleanupResources({ config, io, leases: async () => [evidence({ id: 'root-link', scratchPath: job })] })
  assert.equal(result.skipped[0].reason, 'symlink')
  io = fakeIo({ realpaths: { [scratch]: R('/mnt/real-scratch') }, lstats: { [scratch]: lstatOf('dir') } })
  result = await cleanupResources({ config, io, leases: async () => [evidence({ id: 'parent-link', scratchPath: job })] })
  assert.equal(result.skipped[0].reason, 'symlink')
  assert.equal(result.skipped[0].detail, scratch)
})

test('candidate cap reports truncation only when extra candidates exist', async () => {
  const scratch = R('/rg-cap')
  const paths = [1, 2, 3].map(index => path.join(scratch, `job-${index}`))
  const lstats = { [scratch]: lstatOf('dir') }
  for (const target of paths) lstats[target] = lstatOf('dir')
  const io = fakeIo({ lstats })
  const config = normalizeConfig({ cleanup: { scratchRoots: [scratch], maxCandidates: 2 } })
  let result = await cleanupResources({
    config, io,
    leases: async () => paths.slice(0, 2).map((target, index) => evidence({ id: `c${index}`, scratchPath: target })),
  })
  assert.equal(result.status, 'preview')
  assert.equal(result.candidates.length, 2)
  assert.equal(result.truncated, null)
  result = await cleanupResources({
    config, io,
    leases: async () => paths.map((target, index) => evidence({ id: `c${index}`, scratchPath: target })),
  })
  assert.equal(result.candidates.length, 2)
  assert.equal(result.truncated, 'candidate-cap')
  assert.deepEqual(result.candidates.map(item => item.id), ['c0', 'c1'])
})

test('cleanup checks cancellation between chain lstat calls', async () => {
  const scratch = R('/rg-abort-chain')
  const job = path.join(scratch, 'job')
  const controller = new AbortController()
  const io = fakeIo({ lstats: { [scratch]: lstatOf('dir'), [job]: lstatOf('dir') } })
  const originalLstat = io.lstat
  io.lstat = async target => {
    const stat = await originalLstat(target)
    if (target === scratch) controller.abort()
    return stat
  }
  await assert.rejects(() => cleanupResources({
    config: normalizeConfig({ cleanup: { scratchRoots: [scratch] } }),
    io, leases: async () => [evidence({ id: 'x', scratchPath: job })], signal: controller.signal,
  }), error => error.name === 'AbortError')
})

test('config rejects bad or volume roots and cleanup aborts on request', async () => {
  assert.throws(() => normalizeConfig({ mounts: ['relative/path'] }), /absolute paths only/)
  assert.throws(() => normalizeConfig({ mounts: 'nope' }), /array of absolute paths/)
  assert.throws(() => normalizeConfig({ cleanup: { scratchRoots: [R('/')] } }), /volume root/)
  assert.deepEqual(normalizeConfig({}).mounts, [R('/')])
  await assert.rejects(() => cleanupResources({
    config: normalizeConfig({ cleanup: { scratchRoots: [R('/scratch')] } }),
    io: fakeIo(), leases: async () => [], signal: AbortSignal.abort(),
  }), error => error.name === 'AbortError')
})
