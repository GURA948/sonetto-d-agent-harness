import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { Server } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CdpPage } from '../../dist/browser/cdp-chromium.js';
import { DshHost } from '../../dist/dsh-host.js';

// Instrument the real H-owned CDP connection without attaching another controller.
const root = process.env.MUSE_TEST_BROWSER_OBSERVER;
function record(event) { appendFileSync(join(root, 'trace'), event + '\n'); }
const emit = Server.prototype.emit;
Server.prototype.emit = function (event, ...args) {
  if (event === 'upgrade') record('upgrade-listeners ' + this.listenerCount('upgrade'));
  return emit.call(this, event, ...args);
};
const capture = CdpPage.prototype.viewportJpeg;
CdpPage.prototype.viewportJpeg = async function (viewport, authorize) {
  const hold = join(root, 'hold-capture');
  if (existsSync(hold)) {
    record('capture-held');
    while (existsSync(hold)) await delay(10);
    record('capture-released');
  }
  let checked = false;
  return capture.call(this, viewport, () => {
    authorize();
    if (!checked) record('capture-command');
    checked = true;
  });
};
const click = CdpPage.prototype.clickFixtureAt;
CdpPage.prototype.clickFixtureAt = function (...args) {
  record('point-command');
  return click.apply(this, args);
};

const start = DshHost.prototype.start;
DshHost.prototype.start = function (...args) {
  // Only this synthetic test's temporary per-run service credential.
  if (this.config.phoneToolToken) writeFileSync(join(root, 'fixture-tool-key'), this.config.phoneToolToken, { mode: 0o600 });
  return start.apply(this, args);
};
const run = DshHost.prototype.run;
DshHost.prototype.run = async function (...args) {
  if (JSON.stringify(args[1]).includes('test-hold-phone-status')) {
    const hold = join(root, 'hold-phone-status');
    record('phone-status-held');
    while (existsSync(hold)) await delay(10);
  }
  return run.apply(this, args);
};
