import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { CdpPage } from '../../dist/browser/cdp-chromium.js';
import { BrowserRuntime } from '../../dist/browser/browser-runtime.js';
import { OrdinaryBrowser } from '../../dist/browser/ordinary-browser.js';
import { DshHost } from '../../dist/dsh-host.js';

const root = process.env.MUSE_TEST_BROWSER_MODEL_OBSERVER;
const scope = new AsyncLocalStorage();
const record = event => appendFileSync(join(root, 'trace'), JSON.stringify(event) + '\n');

// Observe actual fresh CDP reads on the one product-owned connection.
const read = CdpPage.prototype.readMarker;
CdpPage.prototype.readMarker = async function (...args) {
  const context = scope.getStore();
  if (context?.phase === 'agent-returned') {
    const db = new DatabaseSync(join(root, 'data', 'control', 'state.sqlite'), { readOnly: true });
    try {
      const row = db.prepare('SELECT status,version,payload FROM browser_tasks WHERE id=?').get(context.taskId);
      const task = JSON.parse(row.payload);
      record({ type: 'resume-commit', status: row.status, version: row.version, documentId: task.verifiedDocumentId });
    } finally { db.close(); }
  }
  if (context) record({ type: 'cdp-read', pageId: this.targetId, ...context });
  const observed = await read.apply(this, args);
  if (context) record({ type: 'cdp-result', pageId: this.targetId, ...context, ...JSON.parse(observed.marker) });
  if (context?.phase === 'owner-return') {
    const hold = join(root, 'hold-owner-return');
    if (existsSync(hold)) {
      record({ type: 'owner-return-held' });
      while (existsSync(hold)) await delay(10);
      record({ type: 'owner-return-released' });
    }
  }
  return observed;
};

const readAgent = BrowserRuntime.prototype.guardedAgentMarker;
BrowserRuntime.prototype.guardedAgentMarker = function (taskId, epochs, ...rest) {
  const phase = scope.getStore()?.phase ?? 'agent-initial';
  return scope.run({ phase, taskId, ...epochs }, () => readAgent.call(this, taskId, epochs, ...rest));
};

for (const [name, phase] of [['handBack', 'owner-return'], ['observeReturned', 'agent-returned']]) {
  const original = OrdinaryBrowser.prototype[name];
  OrdinaryBrowser.prototype[name] = function (...args) {
    return scope.run({ phase, taskId: this.taskId }, () => original.apply(this, args));
  };
}

const click = CdpPage.prototype.clickFixtureAt;
CdpPage.prototype.clickFixtureAt = function (...args) {
  record({ type: 'owner-click', pageId: this.targetId });
  return click.apply(this, args);
};

const run = DshHost.prototype.run;
DshHost.prototype.run = function (sessionId, message, resume, observer, runtimeId, preview, ...rest) {
  record({ type: 'model-run', sessionId, runtimeId, turnId: preview?.turnId });
  return run.call(this, sessionId, message, resume, observer, runtimeId, preview, ...rest);
};
