// Adapter integration gate: builds the shared project gateway through the app-server bundle
// entry, points it at a stub H backend, and asserts the native-facing projections:
// turnHeader.fileChanges, conversationFileChangesV4, snapshot.subagents, approval permission
// cards + decide route, stop -> turns/{id}/cancel, and messages POST -> lost receipt ->
// commandId read-back (same turn, one commit, conflict on changed body, no false accept).
//
// Run: node harness/workbench/project-host.integration.mjs
// Env: SONETTO_V4_CHECKOUT (default D:/Codex/Sonetto/windows/vertin-zcode-v4-20261124)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildProjectGateway } from '../app-server/build-project-gateway.mjs';

const here = import.meta.dirname;
const checkout = process.env.SONETTO_V4_CHECKOUT
  ?? 'D:/Codex/Sonetto/windows/vertin-zcode-v4-20261124';

const dir = mkdtempSync(join(tmpdir(), 'ph-integration-'));
const bundle = join(dir, 'project-gateway.bundle.mjs');
await buildProjectGateway({ checkout, outfile: bundle });
const { openProjectHost } = await import('file://' + bundle.replaceAll('\\', '/'));

const session = randomUUID();
const completedTurn = randomUUID();
const runningTurn = randomUUID();
const childId = randomUUID();
const approvalId = randomUUID();
const planActivityId = 'plan-exit-1';
const seen = { cancel: [], approval: [] };
const messages = new Map();
const seenMessages = { commits: [], receipts: [], conflicts: 0 };
let loseReceipt = true;
let messageMode = 'ok';
let approvalMode = 'ok';
let workbenchMode = 'ok';
// H 的计划目录：决定由 POST 收敛，回执丢失时同一 requestId 重试不得再建回合。
const planState = { mode: 'ok', status: 'pending_review', decisions: new Map(), followUps: 0, seen: [] };

const workbench = {
  session, project: 'stub project', role: 'Vertin',
  turns: [
    { id: completedTurn, position: 1, createdAt: 100, updatedAt: 200, message: '把 hello 改成 hi',
      reply: '已改好', assistant: 'Vertin', status: 'completed', requestId: null, final: '已改好', owned: 1,
      activity: [{ id: 'act-edit', seq: 1, kind: 'tool', name: 'edit_project_text',
        input: JSON.stringify({ oldText: 'hello', newText: 'hi' }),
        output: JSON.stringify({ file: 'note.txt', line: 1, removed: 'hello', inserted: 'hi' }),
        failed: 0, started: 110, ended: 120, duration: 10 }] },
    { id: runningTurn, position: 2, createdAt: 300, updatedAt: 300, message: '跑一个子任务并写文件',
      reply: null, assistant: 'Vertin', status: 'running', requestId: null, owned: 1,
      activity: [
        { id: 'act-create', seq: 1, kind: 'tool', name: 'create_project_file',
          input: JSON.stringify({ path: 'note.txt', text: 'alpha\nbeta\n' }),
          output: JSON.stringify({ file: 'note.txt' }), failed: 0, started: 310, ended: 320, duration: 10 },
        { id: 'child/' + childId, seq: 2, kind: 'subagent', name: '分析员',
          input: JSON.stringify({ title: '读取规格', instruction: '读 README', parentToolCallId: 'call-9/call-9' }),
          output: null, failed: 0, started: 330, ended: null, duration: null },
      ] },
  ],
  modelSelection: { version: 'v1', choice: { provider: 'stub', model: 'stub-model', level: 'high' } },
  pendingInteractions: [], team: { roles: [], tasks: [] },
  plans: [{ turnId: runningTurn, activityId: planActivityId, name: 'ExitPlanMode',
    plan: '# 计划\n1. 改文件', status: 'pending_review' }], inputAvailable: true,
};
const approvals = [{
  id: approvalId, sessionId: session, turnId: runningTurn, version: 'v1', status: 'pending',
  kind: 'command', risk: 'command:workspace', explanation: '将运行测试命令', command: 'npm test', workdir: '.',
  active: true, canApprove: true, canDeny: true, createdAt: 330,
}];

const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const send = (status, body) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  if (url.pathname === '/v1/models') return send(200, { data: [
    { id: 'stub-model', owned_by: 'stub', provider: 'stub', reasoning_levels: ['high'], default_reasoning_level: 'high' },
  ] });
  if (url.pathname === '/v1/approvals') return send(200, { approvals });
  if (url.pathname === `/v1/sessions/${session}/workbench`) {
    if (workbenchMode === 'fail') return send(500, { error: 'workbench_unavailable' });
    return send(200, workbench);
  }
  if (url.pathname === `/v1/sessions/${session}/workbench/team/roles`) return send(200, { roles: [] });
  if (url.pathname === `/v1/sessions/${session}/workbench/team/tasks`) return send(200, { tasks: [] });
  if (url.pathname === `/v1/turns/${runningTurn}/cancel`) {
    seen.cancel.push(runningTurn);
    return send(200, { id: runningTurn, status: 'cancelled' });
  }
  if (url.pathname === `/v1/approvals/${approvalId}`) {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const payload = JSON.parse(body);
      // H 的 preview 不可用是明确拒绝，approval_stale 只是版本过期，都不等于“已处理”。
      if (approvalMode === 'preview') return send(409, { error: 'approval_preview_unavailable' });
      if (approvalMode === 'stale') return send(409, { error: 'approval_stale' });
      seen.approval.push(payload);
      send(200, { id: approvalId, status: 'approved' });
    });
    return;
  }
  if (url.pathname === `/v1/turns/${runningTurn}/plan/decision`) {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const payload = JSON.parse(body);
      if (planState.mode === 'missing') return send(404, { error: 'not_found' });
      planState.seen.push(payload);
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(String(payload.requestId).toLowerCase()))
        return send(400, { error: 'invalid_plan_decision' });
      const fingerprint = JSON.stringify([runningTurn, payload.decision, payload.feedback ?? null]);
      const prior = planState.decisions.get(payload.requestId);
      if (prior && prior.fingerprint !== fingerprint) return send(409, { error: 'plan_decision_conflict' });
      const plan = { turnId: runningTurn, activityId: planActivityId, name: 'ExitPlanMode', plan: '# 计划\n1. 改文件',
        status: prior?.decision === 'approve' ? 'approved' : prior ? 'rejected' : 'pending_review',
        ...(prior ? { decision: prior.decision } : {}) };
      if (prior) return send(200, { plan, followUpTurnId: prior.followUpTurnId });
      if (planState.status !== 'pending_review') return send(409, { error: 'plan_not_pending' });
      const record = { fingerprint, decision: payload.decision,
        followUpTurnId: payload.decision === 'approve' ? randomUUID() : null };
      planState.decisions.set(payload.requestId, record);
      planState.status = payload.decision === 'approve' ? 'approved' : 'rejected';
      planState.followUps++;
      if (planState.mode === 'lose') { planState.mode = 'ok'; request.socket.destroy(); return; }
      send(200, { plan: { ...plan, status: planState.status, decision: record.decision },
        followUpTurnId: record.followUpTurnId });
    });
    return;
  }
  if (url.pathname === `/v1/sessions/${session}/messages`) {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const payload = JSON.parse(body);
      // 畸形回执：requestId 不是原命令、缺 turn id、或会话归属不对，都不能被当成 accepted。
      if (messageMode === 'wrong-id')
        return send(202, { id: randomUUID(), sessionId: session, message: payload.message, requestId: 'other-' + randomUUID() });
      if (messageMode === 'no-id')
        return send(202, { sessionId: session, message: payload.message, requestId: payload.requestId });
      if (messageMode === 'wrong-session')
        return send(202, { id: randomUUID(), sessionId: randomUUID(), message: payload.message, requestId: payload.requestId });
      const prior = messages.get(payload.requestId);
      if (prior && prior.message !== payload.message) {
        seenMessages.conflicts++;
        return send(409, { error: 'message_request_conflict' });
      }
      // H 的 POST 成功回执是顶层 turn 展开并附 requestId：{id,sessionId,...,requestId}。
      if (prior) return send(202, { ...prior.turn, requestId: payload.requestId });
      const turn = { id: randomUUID(), sessionId: session, position: 3, createdAt: 400, updatedAt: 400,
        message: payload.message, reply: null, assistant: 'Vertin', status: 'running', owned: 1, activity: [] };
      messages.set(payload.requestId, { message: payload.message, turn });
      seenMessages.commits.push({ requestId: payload.requestId, turnId: turn.id });
      // H persisted the submission; the first receipt is lost so the client must recover
      // through GET .../messages/{requestId} instead of submitting the text again.
      if (loseReceipt) { loseReceipt = false; request.socket.destroy(); return; }
      send(202, { ...turn, requestId: payload.requestId });
    });
    return;
  }
  if (url.pathname.startsWith(`/v1/sessions/${session}/messages/`)) {
    const requestId = decodeURIComponent(url.pathname.slice(`/v1/sessions/${session}/messages/`.length));
    const record = messages.get(requestId);
    if (record) seenMessages.receipts.push({ requestId, turnId: record.turn.id });
    // GET 的合法形状是 {requestId,turn|null}；缺 turn 字段是畸形，不能当成未知。
    if (messageMode === 'missing-turn') return send(200, { requestId });
    return send(200, { requestId, turn: record?.turn ?? null });
  }
  send(404, { error: 'not_found' });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const workspace = mkdtempSync(join(tmpdir(), 'ph-integration-ws-'));
writeFileSync(join(workspace, 'note.txt'), 'hi\n');
const configFile = join(dir, 'project.json');
writeFileSync(configFile, JSON.stringify({ origin, session, project: 'stub project', workspace, model: 'stub-model' }));

try {
  const host = await openProjectHost(configFile);
  const snapshot = (await host.snapshot()).snapshot;
  const headers = snapshot.rows.window.filter((row) => row.kind === 'turnHeader');
  assert.equal(headers.length, 2);
  const completedHeader = headers.find((row) => row.entityId === completedTurn);
  const runningHeader = headers.find((row) => row.entityId === runningTurn);
  assert.deepEqual(completedHeader.fileChanges, { files: 1, additions: 1, deletions: 1, state: 'active' });
  assert.deepEqual(runningHeader.fileChanges, { files: 1, additions: 2, deletions: 0, state: 'active' });

  assert.equal(snapshot.subagents.running.length, 1);
  assert.equal(snapshot.subagents.running[0].childSessionId, 'sess_' + childId);
  assert.equal(snapshot.subagents.running[0].title, '读取规格');

  const approvalInteraction = snapshot.pendingInteractions
    .find((item) => item.interactionId === 'approval:' + approvalId);
  assert.ok(approvalInteraction, 'approval interaction missing');
  assert.equal(approvalInteraction.payload.toolName, 'Bash');
  assert.equal(approvalInteraction.payload.detail.rawInput.command, 'npm test');

  const fileChanges = host.conversationFileChanges({ target: { entityId: completedTurn } });
  assert.equal(fileChanges.files, 1);
  assert.equal(fileChanges.items[0].path, 'note.txt');
  assert.deepEqual(fileChanges.items[0].patches[0],
    { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-hello', '+hi'] });
  assert.equal(host.conversationFileChanges({ target: { entityId: randomUUID() } }).files, 0);

  // 计划：H 决策接口缺失时不得回退成本机消息，也不得落本机决定文件。
  const planInteraction = snapshot.pendingInteractions.find((item) => item.interactionId === 'plan:' + planActivityId);
  assert.ok(planInteraction, 'plan approval interaction missing');
  planState.mode = 'missing';
  await assert.rejects(host.action({
    type: 'resolveInteraction', sessionId: 'sess_' + session, commandId: 'plan-missing-' + randomUUID(),
    payload: { interactionId: 'plan:' + planActivityId, answer: { action: 'accept', optionId: 'approve' } },
  }), 'missing plan endpoint must not report accepted');
  assert.equal(seenMessages.commits.length, 0, 'missing plan endpoint must not post a substitute message');
  assert.equal(existsSync(join(dir, 'plan-decisions.json')), false, 'no local plan decision file');
  assert.equal(existsSync(join(dir, 'plan-requests.json')), false, 'no local plan request file');

  // 计划决定已落 H、回包丢失：同一 commandId 重试必须复用同一 H requestId，不再建回合。
  planState.mode = 'lose';
  const planCommand = randomUUID();
  const planAnswer = { action: 'accept', optionId: 'approve' };
  await assert.rejects(host.action({
    type: 'resolveInteraction', sessionId: 'sess_' + session, commandId: planCommand,
    payload: { interactionId: 'plan:' + planActivityId, answer: planAnswer },
  }), 'lost plan receipt must reject instead of reporting success');
  assert.equal(planState.followUps, 1, 'H must create exactly one follow-up turn');
  assert.equal(planState.seen[0].requestId, planCommand, 'v4 commandId must be carried to H as requestId');
  const planRetry = await host.action({
    type: 'resolveInteraction', sessionId: 'sess_' + session, commandId: planCommand,
    payload: { interactionId: 'plan:' + planActivityId, answer: planAnswer },
  });
  assert.equal(planRetry.status, 'accepted');
  assert.equal(planState.seen[1].requestId, planCommand, 'retry must reuse the same H requestId');
  assert.equal(planState.followUps, 1, 'retry must not create another follow-up turn');

  // 已决定后用新 commandId 再决定：H 返回 plan_not_pending，只能交回 stale。
  const planLate = await host.action({
    type: 'resolveInteraction', sessionId: 'sess_' + session, commandId: randomUUID(),
    payload: { interactionId: 'plan:' + planActivityId, answer: { action: 'accept', content: { answer: '补充测试' } } },
  });
  assert.equal(planLate.status, 'stale');
  assert.equal(planState.followUps, 1);
  assert.equal(seenMessages.commits.length, 0, 'plan decisions must never post chat messages');

  const resolveAck = await host.action({
    type: 'resolveInteraction', sessionId: 'sess_' + session, commandId: randomUUID(),
    payload: { interactionId: 'approval:' + approvalId, answer: { optionId: 'allowOnce' } },
  });
  assert.equal(resolveAck.status, 'accepted');
  assert.deepEqual(seen.approval, [{ sessionId: session, version: 'v1', decision: 'approve' }]);

  // 普通审批按 H 真实回执分类：preview 不可用是明确拒绝，stale 交回快照刷新。
  approvalMode = 'preview';
  const previewAck = await host.action({
    type: 'resolveInteraction', sessionId: 'sess_' + session, commandId: randomUUID(),
    payload: { interactionId: 'approval:' + approvalId, answer: { optionId: 'allowOnce' } },
  });
  assert.equal(previewAck.status, 'rejected');
  assert.equal(previewAck.reasonCode, 'approval_preview_unavailable');
  approvalMode = 'stale';
  const staleAck = await host.action({
    type: 'resolveInteraction', sessionId: 'sess_' + session, commandId: randomUUID(),
    payload: { interactionId: 'approval:' + approvalId, answer: { optionId: 'allowOnce' } },
  });
  assert.equal(staleAck.status, 'stale');
  approvalMode = 'ok';

  const stopAck = await host.action({
    type: 'stop', sessionId: 'sess_' + session, commandId: randomUUID(),
    payload: { expectedForegroundExecutionId: runningTurn },
  });
  assert.equal(stopAck.status, 'accepted');
  assert.deepEqual(seen.cancel, [runningTurn]);

  // 发送已落 H、回包丢失：同一 commandId 先 POST 被切断，再按原 ID 只读回读。
  const lostCommand = 'msg-' + randomUUID();
  await assert.rejects(host.command(lostCommand, { text: '回包丢失的发送' }),
    'lost HTTP receipt must reject instead of reporting success');
  assert.equal(seenMessages.commits.length, 1, 'first submission must persist exactly once');
  const committed = seenMessages.commits[0];
  const recovered = await host.command(lostCommand);
  assert.equal(recovered.status, 'accepted');
  assert.equal(recovered.commandId, lostCommand);
  assert.equal(seenMessages.receipts.length, 1, 'recovery must read the receipt once');
  assert.equal(seenMessages.receipts[0].turnId, committed.turnId, 'read-back must resolve the same turn');
  assert.equal(seenMessages.commits.length, 1, 'read-back must not submit a second turn');

  // 同 requestId 改正文：H 返回 409，Host 必须暴露明确冲突而不是 accepted。
  await assert.rejects(host.command(lostCommand, { text: '被篡改的正文' }), (error) =>
    error?.status === 409 && error?.code === 'message_request_conflict');
  assert.equal(seenMessages.conflicts, 1, 'changed body must be answered with one conflict');
  assert.equal(seenMessages.commits.length, 1, 'conflict must not create another turn');

  // 未知 commandId 的回读是 turn:null，不得伪报 accepted。
  const unknown = await host.command('msg-unknown-' + randomUUID());
  assert.equal(unknown, null);
  assert.equal(seenMessages.commits.length, 1);

  // 已确认 POST 后展示快照失败：必须按已提交回报，不能退回“未提交”。
  workbenchMode = 'fail';
  const confirmedId = 'msg-' + randomUUID();
  const confirmed = await host.command(confirmedId, { text: '快照失败但仍已提交' });
  workbenchMode = 'ok';
  assert.equal(confirmed.status, 'accepted');
  assert.equal(seenMessages.commits.length, 2, 'confirmed post must persist exactly once');

  // 同一 requestId 同正文重放：H 回同一顶层 turn，不能再建回合。
  const replayed = await host.command(confirmedId, { text: '快照失败但仍已提交' });
  assert.equal(replayed.status, 'accepted');
  assert.equal(replayed.commandId, confirmedId);
  assert.equal(seenMessages.commits.length, 2, 'duplicate requestId must not create another turn');

  // 畸形 POST 回执（错 requestId / 缺 turn id / 错会话）必须抛明确 unknown，不能 accepted。
  messageMode = 'wrong-id';
  await assert.rejects(host.command('msg-' + randomUUID(), { text: '错 ID 的回执' }), /engine_input_unconfirmed/);
  messageMode = 'no-id';
  await assert.rejects(host.command('msg-' + randomUUID(), { text: '缺 turn id 的回执' }), /engine_input_unconfirmed/);
  messageMode = 'wrong-session';
  await assert.rejects(host.command('msg-' + randomUUID(), { text: '错会话的回执' }), /engine_input_unconfirmed/);
  messageMode = 'ok';
  assert.equal(seenMessages.commits.length, 2, 'malformed receipts must not create turns');
  assert.equal(seenMessages.receipts.length, 1, 'malformed receipts must not read back');

  // GET 缺 turn 字段是畸形回执，不能静默等于 turn:null；显式 null 才代表未知。
  messageMode = 'missing-turn';
  await assert.rejects(host.command('msg-' + randomUUID()), /engine_input_unconfirmed/);
  messageMode = 'ok';

  console.log(JSON.stringify({
    ok: true,
    fileChanges: headers.map((row) => row.fileChanges),
    subagents: snapshot.subagents.running.length,
    approval: approvalInteraction.payload.toolName,
    approvalDecision: seen.approval[0].decision,
    approvalPreview: previewAck.status,
    approvalStale: staleAck.status,
    planFollowUps: planState.followUps,
    planRequestIds: planState.seen.map((item) => item.requestId),
    cancel: seen.cancel[0],
    messages: { commits: seenMessages.commits.length, receipts: seenMessages.receipts.length,
      conflicts: seenMessages.conflicts, recoveredTurn: seenMessages.receipts[0].turnId,
      unknownRead: unknown },
  }));
} finally {
  server.close();
}
