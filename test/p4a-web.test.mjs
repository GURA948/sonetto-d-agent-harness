import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { openTrialDom, openSecondary } from './p1d-helpers.mjs';
import { portabilityFixture } from './p4a-helpers.mjs';
import { startInput } from './p3a-helpers.mjs';
import { rawRequest, request, until } from './helpers.mjs';
import { verifyArchive, hashBytes } from '../dist/safe-archive.js';

const elements = (scope, selector) => Array.from(scope.querySelectorAll(selector));
const findButton = (scope, label) => elements(scope, 'button').find((item) => item.textContent.trim() === label && !item.disabled);

function checkInput(input, window, click) {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'checked').set.call(input, true);
  click(input);
}

test('shipped page previews and downloads the same originals from chat, with a readable fallback', async (t) => {
  const f = await portabilityFixture(t), session = f.store.createSession();
  const turn = f.chat.send(session.id, '虚构五类文件的来源交流');
  await f.chat.settled();
  const { document, click } = await openTrialDom(t, f.api);
  await until(() => document.querySelector(`[data-turn-id="${turn.id}"]`));
  click(document.querySelector('.chat-files-entry'));
  (await until(() => document.querySelector('.file-samples'))).open = true;
  click(await until(() => findButton(document, '准备五类虚构样例')));
  await until(() => document.querySelectorAll('.file-card').length >= 5);
  click(document.querySelector('[data-nav="chat"]'));
  const cards = await until(() => { const files = elements(document, '.chat-section .file-card'); return files.length === 5 && files; });
  const kinds = ['pdf', 'docx', 'xlsx', 'png', 'pptx'];
  const content = ['.pdf-fallback', '.document-preview', '.sheet-scroll table', 'img', '.slides-preview li'];
  for (const [i, card] of cards.entries()) {
    click(card.querySelector('button'));
    const dialog = await until(() => document.querySelector('.file-dialog'));
    assert.match(dialog.querySelector('h2').textContent, new RegExp(`\\.${kinds[i]}$`));
    assert.ok(await until(() => dialog.querySelector(content[i])));
    const href = dialog.querySelector('a[download]').getAttribute('href');
    const original = await rawRequest(f.api, 'GET', href);
    assert.equal(original.status, 200);
    assert.equal(hashBytes(original.bytes), new URL(href, 'http://localhost').searchParams.get('version'));
    if (i === 0) {
      assert.ok(!dialog.querySelector('iframe'));
      assert.match(dialog.textContent, /仍可以下载/);
      assert.equal(dialog.querySelector('a[download]').getAttribute('href'), href);
    }
    click(dialog.querySelector('[aria-label="关闭文件预览"]'));
    await until(() => !document.querySelector('.file-dialog'));
  }
});

test('file preview returns focus to the file action and ignores a late response after navigation', async (t) => {
  const f = await portabilityFixture(t), session = f.store.createSession();
  const turn = f.chat.send(session.id, '虚构文件预览焦点');
  await f.chat.settled();
  f.files.samples({ sessionId: session.id, turnId: turn.id, decision: 'create_samples' });
  const captured = Promise.withResolvers(), release = Promise.withResolvers(), read = Promise.withResolvers();
  let holdPreview = false;
  const { document, click } = await openTrialDom(t, f.api, Date.now, (window) => {
    // This DOM fixture does not implement browser focus. Track explicit focus calls.
    let active = null;
    Object.defineProperty(window.document, 'activeElement', { get: () => active });
    const create = window.document.createElement.bind(window.document);
    window.document.createElement = (name, options) => {
      const element = create(name, options);
      Object.defineProperty(element, 'focus', { value() { active = element; } });
      return element;
    };
    const fetch = window.fetch.bind(window);
    window.fetch = async (path, init) => {
      const response = await fetch(path, init);
      if (!holdPreview || !path.includes('/preview?version=')) return response;
      captured.resolve();
      await release.promise;
      return { ...response, json: async () => { const body = await response.json(); read.resolve(); return body; } };
    };
  });
  const trigger = await until(() => document.querySelector('.chat-section .file-card button'));
  const another = document.querySelector('[data-nav="chat"]');
  another.focus();
  assert.equal(document.activeElement, another);
  click(trigger);
  const dialog = await until(() => document.querySelector('.file-dialog'));
  assert.equal(document.activeElement, dialog.querySelector('[aria-label="关闭文件预览"]'));
  const escape = document.createEvent('Event');
  escape.initEvent('keydown', true, true);
  Object.defineProperty(escape, 'key', { value: 'Escape' });
  document.activeElement.dispatchEvent(escape);
  await until(() => !document.querySelector('.file-dialog'));
  assert.equal(document.activeElement, trigger);

  holdPreview = true;
  click(trigger);
  await captured.promise;
  click(document.querySelector('[data-nav="today"]'));
  await until(() => document.querySelector('.app-shell[data-view="today"]'));
  assert.ok(trigger.closest('[hidden]'));
  release.resolve();
  await read.promise;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(!document.querySelector('.file-dialog'));
});

test('shipped page exports a selected chat, verifies backup recovery, and reports revocation', async (t) => {
  const f = await portabilityFixture(t), session = f.store.createSession();
  const one = f.chat.send(session.id, '虚构保留的交流'); await f.chat.settled();
  f.chat.send(session.id, '虚构不导出的另一段'); await f.chat.settled();
  const temporary = f.chat.createSession({ kind: 'temporary' });
  f.chat.send(temporary.id, 'TEMP-FIXTURE-P4A'); await f.chat.settled();
  f.files.samples({ sessionId: session.id, turnId: one.id, decision: 'create_samples' });
  const { document, click, window } = await openTrialDom(t, f.api);
  await until(() => document.querySelector('.sync-caption.current'));
  await openSecondary({ document, click }, 'files');
  await until(() => document.querySelector('.files-view'));
  const radio = document.querySelectorAll('input[name="export-range"]')[1];
  checkInput(radio, window, click);
  const checkbox = await until(() => document.querySelector('.export-turns input[type="checkbox"]'));
  checkInput(checkbox, window, click);
  const exportButton = await until(() => findButton(document, '生成所选导出'));
  click(exportButton);
  const exportLink = await until(() => elements(document, '.archive-list a').find((item) => item.parentElement.textContent.includes('所选聊天')));
  const exported = await rawRequest(f.api, 'GET', exportLink.getAttribute('href'));
  const parsed = verifyArchive(exported.bytes, 'export');
  assert.match(parsed.files['chat.html'].toString(), /虚构保留的交流/);
  assert.doesNotMatch(parsed.files['chat.html'].toString(), /虚构不导出的另一段|TEMP-FIXTURE-P4A/);
  assert.equal(parsed.manifest.details.files, 5);

  click(await until(() => findButton(document, '生成完整备份')));
  const backupLink = await until(() => elements(document, '.archive-list a').find((item) => item.parentElement.textContent.includes('完整恢复备份')));
  const backup = await rawRequest(f.api, 'GET', backupLink.getAttribute('href'));
  assert.equal(verifyArchive(backup.bytes, 'backup').manifest.details.conversations, 1);
  const input = elements(document, 'input[type="file"]').find((item) => item.getAttribute('accept').includes('zip'));
  Object.defineProperty(input, 'files', { value: [new File([backup.bytes], 'fiction.zip', { type: 'application/zip' })] });
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
  click(await until(() => findButton(document, '检查并恢复到测试副本')));
  const restored = await until(() => document.querySelector('.restore-receipt'));
  assert.match(restored.textContent, /资料副本已恢复/);
  assert.match(restored.textContent, /重新登录/);
  const receipt = f.portability.receipts()[0];
  assert.equal(receipt.paused, true);
  assert.equal(JSON.parse(await readFile(join(f.config.dataDir, receipt.directory, 'restore-info.json'), 'utf8')).id, receipt.id);

  click(await until(() => findButton(document, '撤销权限')));
  await until(() => document.querySelector('.permission-row').textContent.includes('已撤销'));
  assert.equal(f.store.permissions.audit().length, 1);
  assert.equal((await rawRequest(f.api, 'GET', backupLink.getAttribute('href'))).status, 409);
});

test('shipped project result exposes its own same-version original and export', async (t) => {
  const f = await portabilityFixture(t), session = f.store.createSession();
  const row = f.development.create(startInput(session.id));
  await f.development.tick(); f.advance(); await f.development.tick();
  const { document, click } = await openTrialDom(t, f.api);
  click(await until(() => document.querySelector('[data-nav="development"]')));
  click((await until(() => document.querySelector(`[data-goal-id="${row.id}"]`))).querySelector('button'));
  click(await until(() => findButton(document, '准备这一版试用')));
  const originals = await until(() => document.querySelector('.task-originals .file-card') && document.querySelector('.task-originals'));
  originals.open = true;
  assert.equal(originals.querySelectorAll('.file-card').length, 2);
  click(originals.querySelector('.file-card button'));
  const preview = await until(() => document.querySelector('.file-dialog'));
  assert.equal((await rawRequest(f.api, 'GET', preview.querySelector('a[download]').getAttribute('href'))).status, 200);
  click(preview.querySelector('[aria-label="关闭文件预览"]'));
  click(await until(() => findButton(originals, '导出这个项目 ›')));
  await until(() => f.portability.list().some((item) => item.kind === 'export'));
  click(findButton(originals, '查看已生成的下载'));
  const link = await until(() => document.querySelector('.archive-list a'));
  const exported = verifyArchive((await rawRequest(f.api, 'GET', link.getAttribute('href'))).bytes, 'export');
  assert.equal(exported.manifest.details.selection.taskId, row.id);
  assert.equal(exported.manifest.details.files, 2);
});

test('shipped page shows the last sync time and takes new chat and todo changes after reconnect', async (t) => {
  const f = await portabilityFixture(t), session = f.store.createSession();
  const first = f.chat.send(session.id, '虚构等待更正的交流'); await f.chat.settled();
  const todo = f.store.life.addTodo({ sessionId: session.id, title: '虚构等待删除的待办', requestKey: 'x' });
  let offline = false;
  const dom = await openTrialDom(t, async (req, res) => {
    if (offline && req.url !== '/' && !req.url.startsWith('/assets/')) { res.statusCode = 503; res.end('{"error":"service_stopping"}'); return; }
    await f.api(req, res);
  });
  const { window, document, click } = dom;
  await until(() => document.querySelector('.sync-caption.current time'));
  const synced = document.querySelector('.sync-caption time').getAttribute('datetime');
  offline = true;
  window.dispatchEvent(new window.Event('offline'));
  await until(() => document.querySelector('.sync-caption.offline'));
  assert.equal(document.querySelector('.sync-caption time').getAttribute('datetime'), synced);
  assert.match(document.querySelector('.transcript').textContent, /虚构等待更正/);
  assert.equal((await request(f.api, 'POST', `/v1/turns/${first.id}/edit`, { version: f.chat.turn(first.id).messageVersion, message: '虚构重连后的消息' })).status, 200);
  f.store.life.deleteTodo(todo.id, todo.version);
  offline = false;
  window.dispatchEvent(new window.Event('online'));
  await until(() => document.querySelector('.transcript').textContent.includes('虚构重连后的消息'));
  assert.match(document.querySelector('.sync-caption').textContent, /已同步/);
  await openSecondary({ document, click }, 'todos');
  await until(() => document.querySelector('.todo-list'));
  assert.ok(!document.querySelector(`[data-todo-id="${todo.id}"]`));
});

test('shipped files page explains an automatic snapshot issue and allows an explicit manual backup', async (t) => {
  const f = await portabilityFixture(t);
  f.store.createSession();
  const issue = { date: '2026-11-13', code: 'archive_too_large' };
  const existing = f.portability.backupIssue.bind(f.portability);
  f.portability.backupIssue = () => issue;
  t.after(() => { f.portability.backupIssue = existing; });
  const dom = await openTrialDom(t, f.api, f.now);
  await until(() => dom.document.querySelector('.sync-caption.current'));
  await openSecondary(dom, 'files');
  const alert = await until(() => dom.document.querySelector('.backup-issue'));
  assert.match(alert.textContent, /自动快照未完成/);
  assert.match(alert.textContent, /大文件/);
  dom.click(await until(() => findButton(dom.document, '手动重试备份')));
  await until(() => f.portability.list().some((archive) => archive.kind === 'backup'));
  assert.equal(dom.calls.filter((entry) => entry.method === 'POST' && entry.path === '/v1/backups').length, 1);
});
