// Private ordinary-CLI profile plugin. There is no command, Remote method or model tool.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const name = 'sonetto-paperclip-worker-runner'
export const inject = ['agentPresets', 'agentDefaultModel', 'sessionController', 'sessions', 'tools', 'llm']
const profile = 'sonetto-paperclip-worker', preset = 'sonetto-worker'
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const exact = (actual, expected) => assert.equal(realpathSync(actual), realpathSync(expected), 'directory mismatch')
function record(path, value) {
  // Only a process result, never a submission ticket. The Python lock owner durably journals the binding.
  const tmp = `${path}.${randomUUID()}.tmp`
  writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 }); renameSync(tmp, path)
}
function checkRoute(route, expected) {
  for (const k of ['provider', 'model', 'reasoningEffort']) assert.equal(route[k] ?? null, expected[k] ?? null, `route ${k}`)
}
function allowedTools(c) {
  return [...(Object.keys(c.skills ?? {}).length ? ['read_team_skill'] : []),
    ...(Object.keys(c.defaultSkills ?? {}).length ? ['project_skill'] : []), ...(c.code ? ['project_read', 'project_check'] : []),
    ...(c.edit ? ['project_write'] : []), ...(c.fields ? ['project_submit'] : []), ...(c.peer ? ['peer_inbox', 'peer_send'] : [])].sort()
}
function physicalSession(c, id, inspect) {
  const logs = readdirSync(c.sessions, { withFileTypes: true }).filter(d => d.isDirectory()).flatMap(d => {
    const parent = join(c.sessions, d.name)
    return readdirSync(parent, { withFileTypes: true }).filter(p => p.isDirectory() && p.name === id)
      .map(p => join(parent, p.name, 'session.v4.jsonl'))
  })
  assert.equal(logs.length, 1, 'expected one physical worker session')
  if (inspect) {
    const file = lstatSync(logs[0])
    assert.ok(file.isFile() && file.nlink === 1 && file.size <= 32 * 2 ** 20)
    assert.equal(realpathSync(logs[0]), logs[0])
  }
  const raw = readFileSync(logs[0]); inspect?.(raw)
  const [h, ...events] = raw.toString('utf8').trimEnd().split('\n').map(JSON.parse)
  assert.equal(h.type, 'session'); assert.equal(h.version, 4); assert.equal(h.id, id); exact(h.cwd, c.runtimeCwd)
  assert.equal(h.isSeeded, false); assert.equal(h.delegationDepth, 0)
  assert.equal(events.findLast(e => e.type === 'agent-preset/selected')?.data.agentPreset ?? h.agentPreset, preset)
  assert.equal(events.findLast(e => e.type === 'permission/preset')?.data.preset, 'read-only')
  assert.equal(events.findLast(e => e.type === 'approval/policy')?.data.policy, 'never')
  assert.equal(events.findLast(e => e.type === 'sandbox/mode')?.data.mode, 'read-only')
  return events
}
function physicalResult(c, id, allowed, inspect) {
  const events = physicalSession(c, id, inspect?.bytes)
  const inputs = events.filter(e => e.type === 'user/message' && e.data.source?.rpcId === c.requestId)
  assert.equal(inputs.length, 1, 'unconfirmed worker request: never resubmit')
  const msg = inputs[0]; assert.equal(msg.data.source.kind, 'user')
  const start = events.slice(0, events.indexOf(msg)).findLast(e => e.type === 'turn/start')
  assert.ok(start, 'request without turn'); const turn = start.data.turn
  const ends = events.filter(e => e.type === 'turn/end' && e.data.turn === turn)
  assert.equal(ends.length, 1); const end = ends[0]; assert.ok(end.seq > msg.seq); assert.equal(end.data.reason.kind, 'completed')
  const window = events.filter(e => e.seq > start.seq && e.seq < end.seq)
  assert.deepEqual(window.filter(e => e.type === 'user/message' && e.data.source?.kind === 'user'), [msg])
  assert.ok(!window.some(e => e.type === 'turn/start' || e.type === 'turn/end'))
  const headers = window.filter(e => e.type === 'request/header'); assert.ok(headers.length, 'missing physical request header')
  for (const { data: { header } } of headers) {
    checkRoute(header.config, c.route); assert.deepEqual((header.tools ?? []).map(t => t.name).sort(), allowed)
  }
  const replies = window.filter(e => e.type === 'assistant/message' && e.data.turn === turn)
  assert.ok(replies.length); const text = replies.at(-1).data.message.content.filter(b => b.type === 'text').map(b => b.text).join('')
  const results = window.filter(e => e.type === 'tool/result' && e.data.turn === turn)
  let decision = null
  const calls = window.filter(e => e.type === 'tool/call' && e.data.turn === turn).map(e => {
    const { name, callId, arguments: args, step } = e.data
    const matches = results.filter(r => r.seq > e.seq && r.data.step === step && r.data.message.toolCallId === callId && r.sourceEventSeqs?.includes(e.seq))
    assert.equal(matches.length, 1, 'missing or ambiguous tool receipt')
    const ok = !matches[0].data.message.isError
    if (ok) { assert.ok(allowed.includes(name)); if (name === 'project_submit') decision = JSON.parse(args) }
    if (ok && name === 'project_read') inspect?.source(matches[0].data.message)
    if (ok && name === 'project_check') inspect?.checked(matches[0].data.message)
    return { name, call: callId, status: ok ? 'completed' : 'failed' }
  })
  assert.equal(results.length, calls.length)
  if (c.project.fields) {
    assert.ok(decision); assert.deepEqual(Object.keys(decision).sort(), [...c.project.fields].sort())
    assert.deepEqual(read(c.project.submission), decision, 'structured decision does not match its physical call')
  }
  return { sessionId: id, requestId: c.requestId, calls, decision, text, turn, terminalSeq: end.seq }
}

// 只读物理回执，不创建宿主、Agent 或模型入口。
export function inspectWorkerReview(c, id) {
  let journalSha256; const checks = []
  assert.match(id, /^session-[0-9a-f-]{36}$/u)
  assert.equal(realpathSync(c.project.submission), c.project.submission)
  const text = message => message.content.filter(b => b.type === 'text').map(b => b.text).join('')
  const result = physicalResult(c, id, allowedTools(c.project), {
    bytes: raw => { journalSha256 = createHash('sha256').update(raw).digest('hex') },
    source: message => { assert.equal(createHash('sha256').update(text(message)).digest('hex'), c.artifactSha256) },
    checked: message => { checks.push(JSON.parse(text(message))) },
  })
  assert.equal(result.decision?.decision, 'approved')
  assert.ok(['project_read', 'project_check', 'project_submit'].every(name => result.calls.some(c => c.name === name && c.status === 'completed')))
  assert.equal(checks.length, 1)
  assert.ok(checks[0].passed === true && Array.isArray(checks[0].checks) && checks[0].checks.length)
  return { ...result, journalSha256, check: checks[0] }
}

async function run(ctx, c) {
  assert.equal(ctx.get('profileContext')?.name, profile); assert.equal(ctx.get('webServer'), undefined)
  const ledger = read(c.ledger), op = ledger.operations[c.requestId]; assert.ok(op)
  exact(process.cwd(), c.runtimeCwd); exact(c.project.workspace, c.workspace)
  assert.ok(['review', 'implement', 'advise'].includes(c.mode))
  assert.ok(!c.project.edit || c.mode === 'implement'); assert.ok(!c.project.peer || c.mode !== 'review')
  const allowed = allowedTools(c.project), api = ctx.sessionController, registry = ctx.agentPresets
  assert.ok((await ctx.llm.listModels(c.route.provider)).some(m => m.id === c.route.model), 'frozen route not advertised')
  checkRoute(await ctx.llm.resolveCallConfig(c.route), c.route)
  let id = op.sessionId ?? ledger.sessionId
  // A cold resume can activate an Agent. Never activate an unconfirmed queue on the reconciliation path.
  assert.ok(['prepare', 'send', 'reconcile'].includes(c.action))
  if (c.action !== 'prepare') {
    assert.ok(op.sessionId && ['bound', 'complete'].includes(op.stage), 'unknown prior creation or submission: never resend')
    assert.equal(op.sessionId, ledger.sessionId)
    if (c.action === 'reconcile') physicalResult(c, id, allowed)
    else {
      assert.equal(op.stage, 'bound')
      const events = physicalSession(c, id)
      assert.ok(!events.some(e => (e.type === 'user/message' ? [e.data] : e.type === 'agent/inbox/spliced' ? e.data.inserted : [])
        .some(m => m.source?.rpcId === c.requestId)), 'request already present; reconcile only')
    }
  } else if (id) physicalSession(c, id)
  if (!id) {
    assert.ok(c.action === 'prepare' && op.stage === 'intent', 'unknown prior creation: never recreate')
    const result = await api.create({ cwd: c.runtimeCwd, agentPreset: preset })
    assert.equal(result.agentPreset, preset); id = result.sessionId
  }
  assert.match(id, /^[a-zA-Z0-9_-]{1,128}$/)
  const resolved = await api.resolveAgent(id); if (resolved.error) throw resolved.error
  const { agent } = resolved; assert.equal(agent.id, id); assert.equal(agent.session.header.id, id)
  exact(agent.session.header.cwd, c.runtimeCwd); assert.equal(registry.composedPreset(agent.ctx), preset)
  assert.equal(registry.presetForSession(agent.session), preset)
  const mount = registry.inspectCompositions(agent.ctx); assert.equal(mount.length, 1); assert.equal(mount[0].id, preset)
  assert.deepEqual(mount[0].leakedServices, [])
  assert.deepEqual(mount[0].modules.map(m => m.moduleName).filter(n => n.startsWith('@deepseek-ai/dsh-sonetto-harness/')),
    ['@deepseek-ai/dsh-sonetto-harness/plugins/swe-agent--trajectory-record'])
  const { scopeOf } = await import('@deepseek-ai/dsh-scope')
  agent.ctx.tools.restrict({ allow: allowed }); const scope = scopeOf(agent.ctx)
  assert.deepEqual(ctx.tools.schemas(scope).map(t => t.name).sort(), allowed)
  // Refuse a profile that merely hides forbidden schemas but lacks the project-tools execution guard.
  assert.equal(ctx.tools.checkGuards({ name: 'bash', agent: scope })?.reason, 'This project role cannot run that tool.')
  if (c.action === 'prepare') {
    assert.equal(op.stage, 'intent'); assert.ok(!op.sessionId)
    if (ledger.sessionId) assert.equal(ledger.sessionId, id)
    const selected = await api.selectModel({ sessionId: id, ...c.route }); checkRoute(selected.selected, c.route)
    checkRoute(agent.model.current(), c.route); await ctx.sessions.flush(agent.session)
    const events = physicalSession(c, id)
    checkRoute(events.findLast(e => e.type === 'model/selection')?.data ?? {}, c.route)
    return record(c.result, { requestId: c.requestId, sessionId: id, stage: 'prepared' })
  }
  if (c.action === 'send') {
    checkRoute(agent.model.current(), c.route)
    const ack = await api.prompt({ sessionId: id, requestId: c.requestId, mode: 'queue', content: [{ type: 'text', text: c.prompt }] }, AbortSignal.timeout(30_000))
    assert.equal(ack.accepted, true); await agent.whenIdle(); await ctx.sessions.flush(agent.session)
  }
  const result = physicalResult(c, id, allowed)
  record(c.result, result)
}
export function apply(ctx, c) {
  const exit = ctx.get('appExit'), ready = ctx.get('appReady'); assert.ok(exit && ready)
  ctx.effect(() => ready.onReady(() => {
    void run(ctx, c).then(() => exit(0), error => { process.stderr.write(`RC5_WORKER_UNKNOWN ${error.stack ?? error}\n`); exit(1) })
  }), name)
}
