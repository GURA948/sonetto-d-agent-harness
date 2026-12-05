import assert from 'node:assert/strict';
import test from 'node:test';
import { DshHost } from '../dist/dsh-host.js';
import { ConversationService } from '../dist/conversation.js';
import { DevelopmentService } from '../dist/development.js';
import { DeliveryWorker } from '../dist/delivery.js';
import { startServer } from '../dist/server.js';
import { createLogger } from '../dist/logger.js';
import { fixture, stdioAllowed, until } from './helpers.mjs';

test('real HTTP/official DSH Host supervise an offline mock task, receive new requirements and deliver matching trial files back to the original side', { timeout: 90000 }, async (t) => {
  if (!await stdioAllowed(t)) return;
  const { config, store, cleanup } = await fixture(t, { MUSE_PORT: '0' });
  const host = new DshHost(config), chat = new ConversationService(store, host, createLogger([], () => {})); cleanup(() => chat.close());
  const development = new DevelopmentService(store, config), worker = new DeliveryWorker(store.delivery); cleanup(() => development.close()); cleanup(() => worker.close());
  await host.start(); let server;
  try { server = await startServer(config, chat, undefined, undefined, undefined, undefined, worker, undefined, undefined, development); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('当前沙箱禁止回环监听；P3-A 真实 HTTP/DSH/合成监督须在普通 Ubuntu 复测。'); return; } throw error; }
  cleanup(() => { server.closeAllConnections(); return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); });
  await development.start();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const http = async (path, value, status = 200) => {
    const response = await fetch(`${origin}${path}`, value === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }); assert.equal(response.status, status); return response.json();
  };
  const main = await http('/v1/sessions', { kind: 'main' }, 201), side = await http('/v1/sessions', { kind: 'side', title: '虚构开发项目' }, 201);
  const send = async (message) => {
    const sent = await http(`/v1/sessions/${side.id}/messages`, { message }, 202);
    const result = await until(async () => { const turn = await http(`/v1/turns/${sent.id}`); return ['completed', 'failed', 'interrupted'].includes(turn.status) && turn; }, 30000); assert.equal(result.status, 'completed'); return result;
  };
  assert.match((await send('/dev start')).reply, /已开始跟进/);
  const task = await until(() => development.list()[0]); await send(`/dev instruct ${task.id} 把标题改为：虚构云端清单`);
  const checked = await until(() => { const row = development.get(task.id); return row.status === 'awaiting_acceptance' && row; }, 15000);
  assert.equal(development.instructions(task.id).every((instruction) => instruction.status === 'delivered'), true);
  assert.match((await send('/dev list')).reply, /等你确认结果/);
  const trial = await http(`/v1/development-tasks/${task.id}/prepare-trial`, { sessionId: side.id, artifactVersion: checked.artifactVersion, targetRevision: checked.targetRevision, decision: 'deliver_trial' });
  const page = await fetch(`${origin}${trial.trialUrl}`); assert.equal(page.status, 200); const html = await page.text(); assert.match(html, /<title>虚构云端清单<\/title>/);
  const files = await http(trial.downloadUrl); assert.equal(files.files.find((file) => file.path === 'index.html').content, html);
  assert.equal(store.delivery.records(main.id).length, 0); assert.ok(store.delivery.records(side.id).length >= 1);
  const approved = await http(`/v1/development-tasks/${task.id}/decision`, { sessionId: side.id, artifactVersion: checked.artifactVersion, targetRevision: checked.targetRevision, decision: 'accept' }); assert.equal(approved.status, 'confirmed');
  await http(`/v1/development-tasks/${task.id}/deploy`, { version: checked.artifactVersion, targetRevision: checked.targetRevision }, 403);
});
