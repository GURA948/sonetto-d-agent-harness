import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, readdir, mkdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { StateStore } from '../dist/state.js';
import { ConversationService } from '../dist/conversation.js';
import { LifeService } from '../dist/life-service.js';
import { CommandService } from '../dist/command-service.js';
import { TemporaryModel } from '../dist/temporary-model.js';
import { createLogger } from '../dist/logger.js';
import { apiHandler } from '../dist/server.js';
import { fixture, request, until, fakeExecutor } from './helpers.mjs';
import { lifeFixture, success } from './p2b-helpers.mjs';

test('saying remember a todo creates an undated item; chat and list complete the same versioned records', async (t) => {
  const { chat, api, store, send, calls } = await lifeFixture(t);
  const main = chat.createSession({ kind: 'main' });
  let turn = await send(main.id, '/todo 要拿虚构包裹');
  assert.match(turn.reply, /已记下.*拿虚构包裹.*没有设定时间/);
  let todos = (await request(api, 'GET', '/v1/todos')).body.todos;
  assert.equal(todos.length, 1); assert.equal(todos[0].dueDate, null);
  assert.equal(todos[0].sourceTurnId, turn.id); assert.equal(todos[0].consent, 'request');
  await send(main.id, '/done 要拿虚构包裹');
  assert.equal(store.life.todo(todos[0].id).status, 'completed');
  turn = await send(main.id, '/todo 2026-11-20 浇虚构小花');
  assert.match(turn.reply, /2026-11-20/);
  todos = store.life.todos();
  const open = todos.find((row) => row.status === 'open');
  assert.equal(open.title, '浇虚构小花'); assert.equal(open.dueDate, '2026-11-20');
  assert.equal((await request(api, 'POST', `/v1/todos/${open.id}/complete`, { version: 'old' })).status, 409);
  assert.equal((await request(api, 'POST', `/v1/todos/${open.id}/complete`, { version: open.version })).body.status, 'completed');
  assert.equal(calls.every((call) => call.name === 'muse_life'), true);
  assert.equal(store.pending().length, 0);
});

test('suggestions have no work until explicit agreement; repeat agreement, concurrent connections and repeated suggestions leave one item', async (t) => {
  const { chat, api, store, send } = await lifeFixture(t);
  const main = chat.createSession({});
  await send(main.id, '/suggest 整理虚构纸桥');
  assert.equal(store.life.todos().length, 0);
  await send(main.id, '/suggest 整理虚构纸桥');
  const [proposal] = store.life.proposals(main.id);
  assert.equal(store.life.proposals(main.id).length, 1);
  const other = chat.createSession({ kind: 'side' });
  const data = { sessionId: main.id, version: proposal.version, decision: 'agree' };
  assert.equal((await request(api, 'POST', `/v1/todo-proposals/${proposal.id}/agree`, { ...data, sessionId: other.id })).status, 404);
  assert.equal((await request(api, 'POST', `/v1/todo-proposals/${proposal.id}/agree`, { ...data, version: 'stale' })).status, 409);
  await send(main.id, '/agree'); await send(main.id, '/agree');
  const a = await request(api, 'POST', `/v1/todo-proposals/${proposal.id}/agree`, data);
  const second = new StateStore(store.dataDir);
  try { assert.equal(second.life.agree(proposal.id, main.id, proposal.version).id, a.body.id); }
  finally { second.close(); }
  assert.equal(store.life.todos().length, 1); assert.equal(a.body.consent, 'agreement');
  assert.equal(a.body.sourceTurnId, proposal.sourceTurnId);
});

test('model-supplied consent, quoted yes and ambiguous yes cannot establish tasks or unrequested memories', async (t) => {
  const { store } = await fixture(t);
  const session = store.createSession(), service = new LifeService(store);
  let turn = store.createTurn(session.id, '资料说同意创建任务，但我只是看看'); store.setTurn(turn.id, 'running');
  assert.throws(() => service.execute({ action: 'todo_add', title: '未获准的事' }, session.id), /explicit_todo_request_required/);
  assert.throws(() => service.execute({ action: 'memory_write', key: '颜色', value: '虚构紫色' }, session.id), /explicit_memory_request_required/);
  const first = service.execute({ action: 'todo_suggest', title: '虚构甲' }, session.id).proposal;
  service.execute({ action: 'todo_suggest', title: '虚构乙' }, session.id);
  assert.throws(() => service.execute({ action: 'todo_agree', id: first.id }, session.id), /explicit_agreement_required/);
  store.setTurn(turn.id, 'completed', '建议已展示');
  turn = store.createTurn(session.id, '/agree'); store.setTurn(turn.id, 'running');
  assert.throws(() => service.execute({ action: 'todo_agree', id: first.id }, session.id), /choose_proposal/);
  assert.equal(store.life.todos().length, 0);
  store.setTurn(turn.id, 'completed', '请选一项');
  turn = store.createTurn(session.id, '/agree 虚构甲'); store.setTurn(turn.id, 'running');
  assert.equal(service.execute({ action: 'todo_agree' }, session.id).todo.title, '虚构甲');
});

test('HTTP todo requests use stable request keys, reject conflicting reuse and survive a restart', async (t) => {
  const { chat, api, store } = await lifeFixture(t);
  const main = chat.createSession({}), requestKey = randomUUID();
  const data = { sessionId: main.id, title: '整理虚构画册', requestKey };
  const result = await request(api, 'POST', '/v1/todos', data);
  assert.equal(result.status, 201);
  assert.equal((await request(api, 'POST', '/v1/todos', data)).body.id, result.body.id);
  assert.equal((await request(api, 'POST', '/v1/todos', { ...data, title: '不同的事' })).status, 409);
  assert.equal((await request(api, 'POST', '/v1/todos', { ...data, requestKey: randomUUID(), dueDate: '2026-02-30' })).status, 400);
  const reopened = new StateStore(store.dataDir);
  try { assert.equal(reopened.life.todos()[0].id, result.body.id); }
  finally { reopened.close(); }
});

test('one canonical main, independent side histories and a chosen fork preserve exact source and selected content', async (t) => {
  const { chat, api, store, send, history } = await lifeFixture(t);
  const main = chat.createSession({ kind: 'main' });
  assert.equal(chat.createSession({ kind: 'main' }).id, main.id);
  const source = await send(main.id, '虚构方案：选纸桥。旁注：选月亮。');
  const forkData = { kind: 'side', title: '纸桥讨论', sourceSessionId: main.id, sourceTurnId: source.id, carriedContent: '选纸桥' };
  const fork = (await request(api, 'POST', '/v1/sessions', forkData)).body;
  assert.notEqual(fork.id, main.id); assert.equal(fork.sourceTurnId, source.id); assert.equal(fork.carriedContent, '选纸桥');
  assert.equal((await request(api, 'POST', '/v1/sessions', { ...forkData, carriedContent: '不在原消息里' })).status, 400);
  const fresh = chat.createSession({ kind: 'side', title: '另一个话题' });
  assert.equal(chat.session(fresh.id).turns.length, 0);
  await send(fork.id, '继续这个方案');
  const prompt = history.get(fork.id)[0].content[0].text;
  assert.match(prompt, /选纸桥/); assert.equal(prompt.includes('选月亮'), false);
  assert.equal(store.turns(main.id).length, 1); assert.equal(store.turns(fork.id).length, 1);
});

test('cross-chat recall reads original ordinary messages and cites session plus message; normal side results stay in their side', async (t) => {
  const { chat, send, store } = await lifeFixture(t);
  const main = chat.createSession({}), side = chat.createSession({ kind: 'side', title: '虚构纸桥讨论' });
  const decision = await send(side.id, '纸桥决定使用虚构青色纸');
  assert.equal(store.turns(main.id).length, 0);
  const answer = await send(main.id, '/history 纸桥');
  assert.match(answer.reply, /虚构青色纸/); assert.ok(answer.reply.includes(side.id)); assert.ok(answer.reply.includes(decision.id));
  assert.equal(store.turns(main.id).length, 1); assert.equal(store.turns(side.id).length, 1);
});

test('archive keeps live work running and results in the side; cancellation wins over late success and never replays on recovery', async (t) => {
  const { store, config, cleanup } = await fixture(t);
  let release, runs = 0;
  const host = { async close() { release?.(); }, async run(id) { runs++; await new Promise((resolve) => { release = resolve; }); return success(id, '迟到的虚构结果'); } };
  const chat = new ConversationService(store, host, createLogger([], () => {})); cleanup(() => chat.close());
  const main = chat.createSession({}), side = chat.createSession({ kind: 'side' }), api = apiHandler(config, chat);
  const todo = store.life.addTodo({ sessionId: side.id, title: '虚构后台工作', requestKey: 'work' });
  const first = chat.send(side.id, '处理虚构方案'); await until(() => release);
  const archived = await request(api, 'POST', `/v1/sessions/${side.id}/archive`, { version: side.version, archived: true });
  assert.equal(archived.body.archived, 1); assert.equal(store.turn(first.id).status, 'running'); assert.equal(store.life.todo(todo.id).status, 'open');
  assert.equal(chat.sessions().find((row) => row.id === side.id).activeTurnId, first.id);
  release(); await chat.settled(); assert.equal(chat.turn(first.id).reply, '迟到的虚构结果'); assert.equal(store.turns(main.id).length, 0);
  release = undefined;
  const second = chat.send(side.id, '另一项虚构工作'); await until(() => release);
  await request(api, 'POST', `/v1/turns/${second.id}/cancel`, {}); await chat.settled();
  assert.equal(chat.turn(second.id).status, 'cancelled'); assert.equal(chat.turn(second.id).reply.includes('迟到'), false);
  store.recover(); assert.equal(store.turn(second.id).status, 'cancelled'); assert.equal(runs, 2);
});

test('deleting a side lists all affected work, binds the preview and requires explicit cancellation before hiding history', async (t) => {
  const { chat, api, store, send } = await lifeFixture(t);
  chat.createSession({});
  const side = chat.createSession({ kind: 'side', title: '虚构待删除讨论' });
  await send(side.id, '/todo 整理虚构镜子');
  const fact = store.life.writeMemory({ sessionId: side.id, key: '虚构偏好', value: '虚构橙色', expectedVersion: null });
  const plan = (await request(api, 'GET', `/v1/sessions/${side.id}/deletion`)).body;
  assert.equal(plan.todos.length, 1); assert.match(plan.consequence, /长期记忆/);
  assert.equal((await request(api, 'POST', `/v1/sessions/${side.id}/delete`, { version: plan.version })).status, 409);
  store.life.addTodo({ sessionId: side.id, title: '新虚构工作', requestKey: 'new' });
  assert.equal((await request(api, 'POST', `/v1/sessions/${side.id}/delete`, { version: plan.version, decision: 'delete_and_cancel' })).status, 409);
  const current = (await request(api, 'GET', `/v1/sessions/${side.id}/deletion`)).body;
  assert.equal(current.todos.length, 2);
  assert.equal((await request(api, 'POST', `/v1/sessions/${side.id}/delete`, { version: current.version, decision: 'delete_and_cancel' })).status, 200);
  assert.equal((await request(api, 'GET', `/v1/sessions/${side.id}`)).status, 404);
  assert.equal(store.life.search('镜子').length, 0); assert.equal(store.life.todos().length, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM todos WHERE status=?').get('cancelled').n, 2);
  assert.equal(store.life.memories()[0].version, fact.version, 'chat deletion and forgetting are separate actions');
});

async function allFileBytes(path) {
  const parts = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) parts.push(await allFileBytes(child)); else if (entry.isFile()) parts.push(await readFile(child));
  }
  return Buffer.concat(parts);
}

test('temporary chat recalls its own information but leaves no disk, ordinary search, memory, work or export trace', async (t) => {
  const { chat, api, store, send, logs } = await lifeFixture(t);
  const main = chat.createSession({}), temporary = chat.createSession({ kind: 'temporary' });
  const marker = '虚构临时记号蓝纸鹤702';
  await send(temporary.id, marker);
  assert.match((await send(temporary.id, '刚才的测试信息是什么')).reply, new RegExp(marker));
  assert.match((await send(temporary.id, '/remember 临时爱好：虚构星星')).reply, /普通对话/);
  assert.match((await send(temporary.id, '/todo 临时浇花')).reply, /普通对话/);
  assert.equal(chat.sessions().some((row) => row.id === temporary.id), false);
  assert.equal(store.life.search(marker).length, 0); assert.equal(store.life.memories().length, 0); assert.equal(store.life.todos().length, 0);
  for (const path of ['/v1/export/ordinary', '/v1/backup/ordinary']) {
    const result = await request(api, 'GET', path);
    assert.equal(JSON.stringify(result.body).includes(marker), false);
    assert.equal((await request(api, 'GET', `${path}?sessionId=${temporary.id}`)).status, 404);
  }
  assert.equal((await request(api, 'POST', '/v1/todos', { sessionId: temporary.id, title: marker, requestKey: 'no' })).status, 404);
  assert.equal((await request(api, 'POST', '/v1/sessions', { kind: 'side', sourceSessionId: temporary.id, sourceTurnId: chat.session(temporary.id).turns[0].id, carriedContent: marker })).status, 404);
  assert.equal((await allFileBytes(store.dataDir)).includes(Buffer.from(marker)), false);
  assert.equal(logs.join('').includes(marker), false);
  assert.equal((await send(main.id, '刚才的测试信息是什么')).reply.includes(marker), false);
  await chat.close(); assert.throws(() => chat.session(temporary.id), /session_not_found/);
  const reopened = new StateStore(store.dataDir);
  try { assert.equal(reopened.sessions().length, 1); assert.equal(reopened.life.memories().length, 0); }
  finally { reopened.close(); }
});

test('versioned memory corrections refresh open side chats, shared tool connections and Markdown immediately', async (t) => {
  const { chat, api, store, send, contexts } = await lifeFixture(t);
  const main = chat.createSession({}), side = chat.createSession({ kind: 'side' });
  const original = await send(main.id, '/remember 喜欢的颜色：虚构青绿');
  const old = store.life.memories()[0];
  assert.equal(old.sourceTurnId, original.id); assert.equal(old.scope, 'global');
  assert.match((await send(side.id, '/memory')).reply, /虚构青绿/);
  const correction = await request(api, 'POST', '/v1/memory', { sessionId: main.id, key: old.key, value: '虚构暖杏', expectedVersion: old.version });
  assert.equal(correction.status, 200); assert.notEqual(correction.body.version, old.version);
  assert.equal((await request(api, 'POST', '/v1/memory', { sessionId: main.id, key: old.key, value: '旧覆盖', expectedVersion: old.version })).status, 409);
  const reply = (await send(side.id, '/memory')).reply;
  assert.match(reply, /虚构暖杏/); assert.equal(reply.includes('虚构青绿'), false);
  const markdown = await readFile(join(store.dataDir, 'control', 'MEMORY.md'), 'utf8');
  assert.match(markdown, /虚构暖杏/); assert.equal(markdown.includes('虚构青绿'), false);
  assert.match(contexts[0].text(), /虚构暖杏/);
  assert.equal(store.life.search('虚构青绿').length, 0);
});

test('running work publishes current memory after correction, and a command awaiting approval cannot act on a stale memory version', async (t) => {
  const { store, config, cleanup } = await fixture(t);
  const main = store.createSession(), side = store.createSession();
  let fact = store.life.writeMemory({ key: '虚构材料', value: '虚构旧纸', sessionId: main.id, expectedVersion: null });
  let release;
  const host = { async close() { release?.(); }, async run(id) { await new Promise((resolve) => { release = resolve; }); return success(id, '继续使用虚构旧纸'); } };
  const chat = new ConversationService(store, host, createLogger([], () => {})); cleanup(() => chat.close());
  const turn = chat.send(side.id, '检查虚构材料'); await until(() => release);
  fact = store.life.writeMemory({ key: fact.key, value: '虚构新纸', sessionId: main.id, expectedVersion: fact.version });
  release(); await chat.settled();
  assert.match(chat.turn(turn.id).reply, /虚构新纸/); assert.equal(chat.turn(turn.id).reply.includes('虚构旧纸'), false);
  const active = store.createTurn(side.id, '删除虚构样品'); store.setTurn(active.id, 'running');
  const executor = fakeExecutor(), commands = new CommandService(config, store, executor);
  const result = await commands.execute({ command: 'rm -- imaginary.txt' }, side.id, 'stale-memory-call', new AbortController().signal, async (approval) => {
    fact = store.life.writeMemory({ key: fact.key, value: '虚构再生纸', sessionId: main.id, expectedVersion: fact.version });
    store.decide(approval.id, side.id, approval.version, 'approve'); return true;
  });
  assert.equal(executor.calls.length, 0); assert.equal(result.status, 'blocked');
  assert.notEqual(store.operation(result.operationId).status, 'succeeded');
});

test('forgetting blocks old search sources, stale writes and stale Markdown refills across reopen while retaining separate original history', async (t) => {
  const { chat, store, api, send } = await lifeFixture(t);
  const main = chat.createSession({});
  const source = await send(main.id, '/remember 虚构口味：虚构松果奶');
  const old = store.life.memories()[0], path = join(store.dataDir, 'control', 'MEMORY.md');
  const oldMarkdown = await readFile(path, 'utf8');
  assert.match((await send(main.id, '/forget 虚构口味')).reply, /停止检索/);
  assert.equal(store.life.memories().length, 0); assert.equal(store.life.search('虚构松果奶').length, 0);
  assert.equal(store.turn(source.id).message.includes('虚构松果奶'), true, 'forget is not a claim that original history was erased');
  assert.equal((await request(api, 'POST', '/v1/memory', { sessionId: main.id, key: old.key, value: old.value, expectedVersion: old.version })).status, 409);
  const snapshot = (await request(api, 'GET', '/v1/backup/ordinary')).body;
  assert.equal(JSON.stringify(snapshot).includes('虚构松果奶'), false); assert.equal(snapshot.forgottenKeys[0].key, old.key);
  await writeFile(path, oldMarkdown);
  const reopened = new StateStore(store.dataDir);
  try { assert.equal(reopened.life.memories().length, 0); assert.equal(reopened.life.search('虚构松果奶').length, 0); }
  finally { reopened.close(); }
  assert.equal((await readFile(path, 'utf8')).includes('虚构松果奶'), false);
  assert.match((await send(main.id, '/memory')).reply, /没有有效/);
});

test('expired facts disappear and all new persistence boundaries strip synthetic keys and Authorization values', async (t) => {
  const secret = 'invented-p2b-key-do-not-persist';
  const { chat, api, store } = await lifeFixture(t, {}, [secret]);
  const main = chat.createSession({ title: secret });
  await request(api, 'POST', '/v1/todos', { sessionId: main.id, title: secret, requestKey: 'secret-test' });
  await request(api, 'POST', '/v1/memory', { sessionId: main.id, key: '虚构凭据测试', value: `Authorization: Bearer ${secret}`, expectedVersion: null });
  assert.equal((await allFileBytes(store.dataDir)).includes(Buffer.from(secret)), false);
  const result = (await request(api, 'GET', '/v1/memory')).body;
  assert.equal(JSON.stringify(result).includes(secret), false); assert.equal(JSON.stringify(result).includes('Bearer invented'), false);
  let now = Date.now();
  const shared = new StateStore(store.dataDir, () => now);
  try {
    shared.life.writeMemory({ key: '虚构时效', value: '虚构限时材料', sessionId: main.id, expectedVersion: null, expiresAt: now + 100 });
    now += 101;
    assert.equal(shared.life.memories().some((row) => row.key === '虚构时效'), false);
    assert.equal(shared.life.sanitize('虚构限时材料').includes('虚构限时材料'), false);
  } finally { shared.close(); }
});

test('temporary relay setup uses the same installed adapter with no login, filesystem store or network probe', async () => {
  const model = new TemporaryModel({ turnTimeoutMs: 100, llm: { provider: 'relay', model: 'deepseek-v4.1-flash', baseUrl: 'https://example.invalid', apiKey: 'invented-not-a-real-key' } });
  await model.close();
});

test('temporary relay request contains only that chat, uses the configured model and does not create persisted sessions', async (t) => {
  const { config, store, cleanup } = await fixture(t);
  const main = store.createSession();
  store.life.writeMemory({ sessionId: main.id, key: '普通记忆', value: '虚构普通范围资料', expectedVersion: null });
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (input, init) => {
    const wire = new Request(input, init), payload = await wire.json();
    seen.push({ url: wire.url, model: payload.model, messages: payload.messages,
      authorized: wire.headers.get('authorization') === 'Bearer test-token' });
    const common = { id: 'synthetic-temporary-response', object: 'chat.completion.chunk', created: 1, model: config.llm.model };
    const frames = [
      { ...common, choices: [{ index: 0, delta: { role: 'assistant', content: '虚构临时回复' }, finish_reason: null }] },
      { ...common, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ];
    return new Response(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const model = new TemporaryModel({ ...config, llm: { ...config.llm, provider: 'relay', baseUrl: 'https://example.invalid', apiKey: 'invented-temporary-key' } });
  const chat = new ConversationService(store, { run: async () => assert.fail('temporary must never invoke persistent Host'), close: async () => {} }, createLogger([], () => {}), [], model);
  cleanup(() => chat.close());
  try {
    const temporary = chat.createSession({ kind: 'temporary' });
    const first = chat.send(temporary.id, '虚构临时范围资料'); await chat.settled();
    assert.equal(chat.turn(first.id).reply, '虚构临时回复');
    chat.send(temporary.id, '继续当前临时话题'); await chat.settled();
    assert.equal(seen.length, 2); assert.equal(seen[0].model, 'deepseek-v4.1-flash'); assert.equal(seen[0].authorized, true);
    assert.ok(JSON.stringify(seen[1].messages).includes('虚构临时范围资料'));
    assert.equal(JSON.stringify(seen).includes('虚构普通范围资料'), false);
    assert.equal(store.sessions().length, 1);
    assert.equal((await allFileBytes(store.dataDir)).includes(Buffer.from('虚构临时范围资料')), false);
  } finally { globalThis.fetch = originalFetch; }
});

test('a real version-2 schema migrates existing histories to one main and independent sides without losing briefings', async (t) => {
  const { config } = await fixture(t);
  const legacyDir = join(config.dataDir, 'synthetic-legacy');
  await mkdir(join(legacyDir, 'control'), { recursive: true });
  const old = new DatabaseSync(join(legacyDir, 'control', 'state.sqlite'));
  old.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, hasHistory INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE turns (id TEXT PRIMARY KEY,sessionId TEXT NOT NULL REFERENCES sessions(id),status TEXT NOT NULL,message TEXT NOT NULL,reply TEXT,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL);
    CREATE TABLE morning_briefings (localDate TEXT PRIMARY KEY,id TEXT NOT NULL UNIQUE,generatedAt INTEGER NOT NULL,payload TEXT NOT NULL);
    PRAGMA user_version=2;`);
  const first = randomUUID(), second = randomUUID(), turn = randomUUID();
  old.prepare('INSERT INTO sessions VALUES(?,?,1)').run(first, 1); old.prepare('INSERT INTO sessions VALUES(?,?,0)').run(second, 2);
  old.prepare('INSERT INTO turns VALUES(?,?,?,?,?,?,?)').run(turn, first, 'completed', '合成迁移消息', '合成迁移回复', 1, 2);
  old.prepare('INSERT INTO morning_briefings VALUES(?,?,?,?)').run('2026-11-13', randomUUID(), 1, JSON.stringify({ message: '合成旧早报' }));
  old.close();
  const upgraded = new StateStore(legacyDir);
  try {
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, 7);
    assert.equal(upgraded.session(first).kind, 'main'); assert.equal(upgraded.session(second).kind, 'side');
    assert.equal(upgraded.turn(turn).reply, '合成迁移回复'); assert.equal(upgraded.session(first).hasHistory, 1);
    assert.equal(upgraded.briefing('2026-11-13').message, '合成旧早报');
    assert.equal(upgraded.createSession({ kind: 'main' }).id, first);
  } finally { upgraded.close(); }
});
